/**
 * End-to-end synchronization tests bridging koe's real client sync stack
 * (`KoeStorage`, `KoeNetworkClient`, `SyncClient`, `src/core/*`) directly
 * against koe's real Cloudflare Worker (`worker/src/index.ts`) backed by
 * `worker/migrations/0001_init.sql` on in-memory `node:sqlite` (`SqliteD1Fixture`).
 *
 * Uses `node:module` `registerHooks` to provide a test-process-only lightweight
 * `"nsh"` stub so unmodified `src/platform/*` and `src/sync/*` run directly in Node.
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const NSH_STUB_URL = "koe-e2e-stub:nsh";
const NSH_STUB_SOURCE = `
const fallbackStore = new Map();
export const Storage = {
  async getItem(key) {
    return fallbackStore.has(key) ? fallbackStore.get(key) : null;
  },
  async setItem(key, value) {
    fallbackStore.set(key, String(value));
  },
  async removeItem(key) {
    fallbackStore.delete(key);
  },
  async keys() {
    return Array.from(fallbackStore.keys());
  },
  async clear() {
    fallbackStore.clear();
  },
};
export function network() {
  return { online: true };
}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "nsh") {
      return { url: NSH_STUB_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === NSH_STUB_URL) {
      return {
        format: "module",
        source: NSH_STUB_SOURCE,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const [
  coreMod,
  idMod,
  storageMod,
  networkMod,
  syncClientMod,
  workerMod,
  d1FixtureMod,
] = await Promise.all([
  import("../../src/core/index.ts"),
  import("../../src/platform/id.ts"),
  import("../../src/platform/storage.ts"),
  import("../../src/platform/network.ts"),
  import("../../src/sync/sync-client.ts"),
  import("../../worker/src/index.ts"),
  import("../../worker/test/d1-sqlite-fixture.ts"),
]);

const {
  MAX_SYNC_BATCH_SIZE,
  SYNC_SCHEMA_VERSION,
  replayEventsByEntity,
} = coreMod;
const { createReviewEventFactory, getOrCreateDeviceId } = idMod;
const { KoeStorage, STORAGE_HARD_LIMIT_BYTES, utf8ByteLength } = storageMod;
const { DEFAULT_API_BASE_URL, KoeNetworkClient } = networkMod;
const { SyncClient } = syncClientMod;
const worker = workerMod.default;
const {
  D1_MAX_BOUND_PARAMS,
  SqliteD1Fixture,
  installNodeTimingSafeEqual,
} = d1FixtureMod;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = dirname(dirname(__dirname));
const MIGRATION_PATH = join(REPO_ROOT, "worker", "migrations", "0001_init.sql");

const PRIMARY_TOKEN = "koe-e2e-primary-token-2026-alpha";
const SECONDARY_TOKEN = "koe-e2e-secondary-token-2026-beta";
const T0 = Date.UTC(2026, 11, 18, 10, 0, 0, 0);

function fixedBytes(fill) {
  return (length) => new Uint8Array(length).fill(fill);
}

/**
 * Isolated per-device in-memory StorageBackend enforcing NSH's 5 MiB quota cap.
 */
function createInMemoryStorageBackend(limitBytes = STORAGE_HARD_LIMIT_BYTES) {
  const map = new Map();

  function totalBytes() {
    let sum = 0;
    for (const [k, v] of map.entries()) {
      sum += utf8ByteLength(k) + utf8ByteLength(v);
    }
    return sum;
  }

  return {
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      const strVal = String(value);
      const prev = map.has(key) ? map.get(key) : null;
      const prevBytes = prev === null ? 0 : utf8ByteLength(key) + utf8ByteLength(prev);
      const nextBytes = utf8ByteLength(key) + utf8ByteLength(strVal);
      if (totalBytes() - prevBytes + nextBytes > limitBytes) {
        const err = new Error("ERR_NSH_QUOTA_EXCEEDED");
        err.code = "ERR_NSH_QUOTA_EXCEEDED";
        throw err;
      }
      map.set(key, strVal);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async keys() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };
}

/**
 * Harness wiring a real Worker + SqliteD1Fixture to N simulated devices
 * using unmodified `KoeStorage`, `KoeNetworkClient`, and `SyncClient`.
 */
function createSyncE2eCluster(options = {}) {
  const fixture = new SqliteD1Fixture();
  fixture.applyMigrationFile(MIGRATION_PATH);

  const env = {
    DB: fixture,
    SYNC_TOKEN_PRIMARY: options.primaryToken ?? PRIMARY_TOKEN,
    SYNC_TOKEN_SECONDARY: options.secondaryToken ?? SECONDARY_TOKEN,
    ALLOWED_ORIGINS: "https://koe.eruoo.dev",
  };

  const requestLog = [];

  async function createDevice({
    name,
    token = PRIMARY_TOKEN,
    randomFill = 0x11,
    initialOnline = true,
    origin = "https://koe.eruoo.dev",
    now = () => T0,
  }) {
    let online = initialOnline;
    const backend = createInMemoryStorageBackend();
    const storage = new KoeStorage({ backend });
    const { deviceId } = await getOrCreateDeviceId(storage, {
      now,
      randomBytes: fixedBytes(randomFill),
    });

    const fetchFn = async (input, init = {}) => {
      const headers = new Headers(init.headers ?? {});
      if (origin) {
        headers.set("Origin", origin);
      }
      const req = new Request(input, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        signal: init.signal,
      });

      let parsedBody = null;
      if (typeof init.body === "string") {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = null;
        }
      }

      const res = await worker.fetch(req, env);
      requestLog.push({
        device: name,
        url: input,
        method: req.method,
        status: res.status,
        eventCount: Array.isArray(parsedBody?.events)
          ? parsedBody.events.length
          : 0,
        cursor: parsedBody?.cursor ?? null,
      });
      return res;
    };

    const networkClient = new KoeNetworkClient({
      apiBaseUrl: DEFAULT_API_BASE_URL,
      fetchFn,
      isOnline: () => online,
    });

    const syncClient = new SyncClient({
      storage,
      networkClient,
      apiBaseUrl: DEFAULT_API_BASE_URL,
      token,
      now,
    });

    const makeEvent = createReviewEventFactory({
      deviceId,
      now,
      randomBytes: fixedBytes(randomFill),
    });

    return {
      name,
      deviceId,
      storage,
      networkClient,
      syncClient,
      makeEvent,
      setOnline(flag) {
        online = Boolean(flag);
      },
    };
  }

  return {
    fixture,
    env,
    requestLog,
    createDevice,
    close() {
      fixture.close();
    },
  };
}

let timingSafeGuard;

before(() => {
  timingSafeGuard = installNodeTimingSafeEqual();
});

after(() => {
  timingSafeGuard.restore();
});

describe("koe client <-> Cloudflare Worker SQLite E2E sync", () => {
  it("Scenarios 1 & 2: JA + EN full event types roundtrip sync and cross-device 100% bit-identical state", async () => {
    const cluster = createSyncE2eCluster();
    try {
      let clockA = T0;
      let clockB = T0 + 600_000;
      const deviceA = await cluster.createDevice({
        name: "device-a",
        randomFill: 0x11,
        now: () => clockA,
      });
      const deviceB = await cluster.createDevice({
        name: "device-b",
        randomFill: 0x22,
        now: () => clockB,
      });

      // Device A produces full JA (listen + quizzes -> lit) and EN (collect + review + archive) events.
      const jaListen = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_listen",
        payload: { source: "chart" },
        occurred_at: T0,
      });
      const jaQuiz1 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 5_000,
      });
      const jaQuiz2 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 10_000,
      });
      const jaQuiz3 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 15_000,
      });

      const enCollectArchived = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:resilient",
        kind: "en_vocab_collect",
        payload: {
          word: "resilient",
          lemma: "resilient",
          clip_id: "en-clip-01",
          gloss: "able to recover quickly from failure",
          context: "A resilient queue survives transient network drops.",
        },
        occurred_at: T0 + 20_000,
      });
      const enReviewArchived = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:resilient",
        kind: "en_vocab_review",
        payload: { rating: "good" },
        occurred_at: T0 + 30_000,
      });
      const enArchive = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:resilient",
        kind: "en_vocab_archive",
        payload: { archived: true },
        occurred_at: T0 + 40_000,
      });

      const enCollectActive = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:idempotent",
        kind: "en_vocab_collect",
        payload: {
          word: "idempotent",
          lemma: "idempotent",
          clip_id: "en-clip-02",
          gloss: "safe to retry without changing final outcome",
        },
        occurred_at: T0 + 50_000,
      });
      const enReviewActive = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:idempotent",
        kind: "en_vocab_review",
        payload: { rating: "easy" },
        occurred_at: T0 + 60_000,
      });

      const allEvents = [
        jaListen,
        jaQuiz1,
        jaQuiz2,
        jaQuiz3,
        enCollectArchived,
        enReviewArchived,
        enArchive,
        enCollectActive,
        enReviewActive,
      ];

      const enqueueRes = await deviceA.syncClient.enqueueEvents(allEvents);
      assert.equal(enqueueRes.ok, true);
      assert.equal(enqueueRes.pendingCount, allEvents.length);

      clockA = T0 + 70_000;
      const syncA = await deviceA.syncClient.syncNow();
      assert.equal(syncA.ok, true);
      assert.equal(syncA.status, "synced");
      assert.equal(syncA.batchesSent, 1);
      assert.equal(syncA.acceptedCount, allEvents.length);
      assert.equal(syncA.pendingCount, 0);
      assert.equal(syncA.cursor, allEvents.length);
      assert.ok(timingSafeGuard.callCount > 0, "Worker must use timingSafeEqual");

      // Verify Device A's local snapshots match authoritative deterministic replay.
      const snapsA = await deviceA.storage.getAllSnapshots();
      assert.equal(snapsA.length, 3);

      const jaSnapA = await deviceA.storage.getSnapshot("ja:a");
      assert.ok(jaSnapA && jaSnapA.channel === "ja");
      assert.equal(jaSnapA.state.status, "lit");
      assert.equal(jaSnapA.state.box, 4); // listen -> 1, +3 quizzes -> 4
      assert.equal(jaSnapA.state.seen_count, 4);
      assert.equal(jaSnapA.state.correct_count, 3);
      assert.equal(jaSnapA.state.wrong_count, 0);
      assert.equal(jaSnapA.state.streak, 3);

      const enResilientA = await deviceA.storage.getSnapshot("en:resilient");
      assert.ok(enResilientA && enResilientA.channel === "en");
      assert.equal(enResilientA.state.word, "resilient");
      assert.equal(enResilientA.state.archived, true);
      assert.equal(enResilientA.state.last_rating, "good");
      assert.equal(enResilientA.state.last_reviewed_at, T0 + 30_000);
      assert.equal(enResilientA.state.card.reps, 1);
      assert.ok(enResilientA.state.card.stability > 0);
      assert.equal(
        enResilientA.state.card.last_review,
        new Date(T0 + 30_000).toISOString(),
      );

      const expectedReplay = replayEventsByEntity(allEvents, {
        "ja:a": 4,
        "en:resilient": 7,
        "en:idempotent": 9,
      });
      const expectedSorted = [...expectedReplay].sort((a, b) =>
        a.entity_id < b.entity_id ? -1 : a.entity_id > b.entity_id ? 1 : 0,
      );
      assert.deepEqual(snapsA, expectedSorted);

      // Scenario 2: Device B pulls from cursor 0 and matches Device A bit-for-bit.
      const metaBBefore = await deviceB.storage.readMeta();
      assert.equal(metaBBefore.sync_cursor, 0);

      const syncB = await deviceB.syncClient.syncNow();
      assert.equal(syncB.ok, true);
      assert.equal(syncB.status, "synced");
      assert.equal(syncB.batchesSent, 1);
      assert.equal(syncB.acceptedCount, 0);
      assert.equal(syncB.appliedSnapshots, 3);
      assert.equal(syncB.pendingCount, 0);
      assert.equal(syncB.cursor, syncA.cursor);

      const snapsB = await deviceB.storage.getAllSnapshots();
      assert.deepEqual(snapsB, snapsA);
      assert.equal(JSON.stringify(snapsB), JSON.stringify(snapsA));

      // Verify JA lit state and EN FSRS card fields explicitly on Device B.
      const jaSnapB = await deviceB.storage.getSnapshot("ja:a");
      assert.equal(jaSnapB.state.status, "lit");
      assert.equal(jaSnapB.state.box, jaSnapA.state.box);
      assert.equal(jaSnapB.state.streak, jaSnapA.state.streak);

      const enResilientB = await deviceB.storage.getSnapshot("en:resilient");
      assert.deepEqual(enResilientB.state.card, enResilientA.state.card);
      assert.equal(enResilientB.state.archived, true);
      assert.equal(enResilientB.state.last_rating, "good");

      // Idempotent second pull on Device B returns 0 snapshots and keeps cursor stable.
      const syncB2 = await deviceB.syncClient.syncNow();
      assert.equal(syncB2.ok, true);
      assert.equal(syncB2.appliedSnapshots, 0);
      assert.equal(syncB2.cursor, syncA.cursor);
    } finally {
      cluster.close();
    }
  });

  it("Scenario 3: dual-device offline concurrent writes, cross-sync convergence, and idempotent retry across seq gaps", async () => {
    const cluster = createSyncE2eCluster();
    try {
      const deviceA = await cluster.createDevice({
        name: "device-a",
        randomFill: 0x31,
        now: () => T0 + 100_000,
      });
      const deviceB = await cluster.createDevice({
        name: "device-b",
        randomFill: 0x32,
        now: () => T0 + 100_000,
      });

      // Establish shared baseline on both devices.
      const seedEvent = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_listen",
        payload: { source: "chart" },
        occurred_at: T0,
      });
      await deviceA.syncClient.enqueueEvent(seedEvent);
      assert.equal((await deviceA.syncClient.syncNow()).ok, true);
      assert.equal((await deviceB.syncClient.syncNow()).ok, true);

      // Both devices go offline and concurrently write to both shared and disjoint entities.
      deviceA.setOnline(false);
      deviceB.setOnline(false);

      const offlineA1 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 10_000,
      });
      const offlineA2 = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:throughput",
        kind: "en_vocab_collect",
        payload: {
          word: "throughput",
          clip_id: "en-clip-05",
          gloss: "rate of completed operations",
        },
        occurred_at: T0 + 12_000,
      });

      const offlineB1 = deviceB.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 20_000,
      });
      const offlineB2 = deviceB.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:throughput",
        kind: "en_vocab_review",
        payload: { rating: "hard" },
        occurred_at: T0 + 25_000,
      });
      const offlineB3 = deviceB.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:sa",
        kind: "ja_kana_quiz",
        payload: { correct: true },
        occurred_at: T0 + 28_000,
      });

      await deviceA.syncClient.enqueueEvents([offlineA1, offlineA2]);
      await deviceB.syncClient.enqueueEvents([offlineB1, offlineB2, offlineB3]);

      const offlineTryA = await deviceA.syncClient.syncNow();
      assert.equal(offlineTryA.ok, false);
      assert.equal(offlineTryA.status, "offline");
      assert.equal(offlineTryA.pendingCount, 2);

      // Reconnect and cross-sync A -> B -> A.
      deviceA.setOnline(true);
      deviceB.setOnline(true);

      const syncA1 = await deviceA.syncClient.syncNow();
      assert.equal(syncA1.ok, true);
      assert.equal(syncA1.pendingCount, 0);

      const syncB1 = await deviceB.syncClient.syncNow();
      assert.equal(syncB1.ok, true);
      assert.equal(syncB1.pendingCount, 0);
      assert.ok(syncB1.cursor > syncA1.cursor);

      const syncA2 = await deviceA.syncClient.syncNow();
      assert.equal(syncA2.ok, true);
      assert.equal(syncA2.cursor, syncB1.cursor);

      // Both devices must converge bit-for-bit on all 3 entities.
      const snapsA = await deviceA.storage.getAllSnapshots();
      const snapsB = await deviceB.storage.getAllSnapshots();
      assert.equal(snapsA.length, 3);
      assert.deepEqual(snapsA, snapsB);

      const kaSnap = await deviceA.storage.getSnapshot("ja:ka");
      assert.equal(kaSnap.state.status, "lit");
      assert.equal(kaSnap.state.box, 3); // listen(1) + quizA(2) + quizB(3)
      assert.equal(kaSnap.state.seen_count, 3);
      assert.equal(kaSnap.state.correct_count, 2);
      assert.equal(kaSnap.state.streak, 2);

      const throughputSnap = await deviceA.storage.getSnapshot("en:throughput");
      assert.equal(throughputSnap.state.word, "throughput");
      assert.equal(throughputSnap.state.last_rating, "hard");
      assert.equal(throughputSnap.state.card.reps, 1);

      // Simulate client crash recovery: replay an already-accepted event idempotently.
      const countBeforeRetry = Number(
        cluster.fixture.raw
          .prepare("SELECT COUNT(*) AS cnt FROM review_events")
          .get().cnt,
      );
      assert.equal(countBeforeRetry, 6);

      const replayedDuplicate = {
        ...offlineA1,
        payload: { hint_used: false, correct: true }, // reversed key order
      };
      await deviceA.syncClient.enqueueEvent(replayedDuplicate);
      const retryRes = await deviceA.syncClient.syncNow();
      assert.equal(retryRes.ok, true);
      assert.equal(retryRes.acceptedCount, 1);
      assert.equal(retryRes.pendingCount, 0);

      const countAfterRetry = Number(
        cluster.fixture.raw
          .prepare("SELECT COUNT(*) AS cnt FROM review_events")
          .get().cnt,
      );
      assert.equal(countAfterRetry, 6, "Idempotent retry must not insert duplicate rows");

      const kaAfterRetry = await deviceA.storage.getSnapshot("ja:ka");
      assert.equal(kaAfterRetry.state.seen_count, 3, "Zero duplicate counting");
      assert.equal(kaAfterRetry.state.correct_count, 2, "Zero duplicate counting");

      // Next brand-new event after an AUTOINCREMENT gap must propagate cleanly.
      const afterGapEvent = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ta",
        kind: "ja_kana_listen",
        payload: { source: "drill" },
        occurred_at: T0 + 40_000,
      });
      await deviceA.syncClient.enqueueEvent(afterGapEvent);
      const syncA3 = await deviceA.syncClient.syncNow();
      assert.equal(syncA3.ok, true);
      assert.ok(
        syncA3.cursor > syncA2.cursor,
        `Expected monotonic server_seq advance (${syncA3.cursor} > ${syncA2.cursor})`,
      );

      const syncB2 = await deviceB.syncClient.syncNow();
      assert.equal(syncB2.ok, true);
      assert.equal(syncB2.cursor, syncA3.cursor);
      assert.deepEqual(
        await deviceA.storage.getAllSnapshots(),
        await deviceB.storage.getAllSnapshots(),
      );
      const taOnB = await deviceB.storage.getSnapshot("ja:ta");
      assert.ok(taOnB && taOnB.state.seen_count === 1);
    } finally {
      cluster.close();
    }
  });

  it("Scenario 3b (PR-11 F1): real in-flight Phase 3 concurrent interleaving converges both devices with zero lost events and zero double-counting", async () => {
    const cluster = createSyncE2eCluster();
    try {
      const deviceA = await cluster.createDevice({
        name: "device-a",
        randomFill: 0x3a,
        now: () => T0 + 150_000,
      });
      const deviceB = await cluster.createDevice({
        name: "device-b",
        randomFill: 0x3b,
        now: () => T0 + 150_000,
      });

      // Establish shared baseline (ja:ka listen -> seq 1) on both devices.
      const seedEvent = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_listen",
        payload: { source: "chart" },
        occurred_at: T0,
      });
      await deviceA.syncClient.enqueueEvent(seedEvent);
      assert.equal((await deviceA.syncClient.syncNow()).ok, true);
      assert.equal((await deviceB.syncClient.syncNow()).ok, true);

      // Both devices enqueue concurrent updates touching shared entity `ja:ka` plus disjoint entities.
      const eventA1 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 10_000,
      });
      const eventA2 = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:interleave",
        kind: "en_vocab_collect",
        payload: {
          word: "interleave",
          clip_id: "en-clip-07",
          gloss: "alternate steps of concurrent operations",
        },
        occurred_at: T0 + 12_000,
      });

      const eventB1 = deviceB.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ka",
        kind: "ja_kana_quiz",
        payload: { correct: true, hint_used: false },
        occurred_at: T0 + 20_000,
      });
      const eventB2 = deviceB.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:ki",
        kind: "ja_kana_listen",
        payload: { source: "drill" },
        occurred_at: T0 + 25_000,
      });

      await deviceA.syncClient.enqueueEvents([eventA1, eventA2]);
      await deviceB.syncClient.enqueueEvents([eventB1, eventB2]);

      // Pause Device A right before Phase 3 (snapshot upsert + downstream pull) via SqliteD1Fixture.onBeforeBatch.
      let releaseDeviceAPhase3;
      let phase3PausedCount = 0;
      const deviceAPausedBeforePhase3 = new Promise((resolve) => {
        cluster.fixture.onBeforeBatch = async (ctx) => {
          const isDeviceAPhase3 =
            phase3PausedCount === 0 &&
            ctx.statements.some(
              (s) =>
                s.sql.includes("INSERT INTO entity_snapshots") &&
                s.params[0] === "en:interleave",
            );
          if (isDeviceAPhase3) {
            phase3PausedCount += 1;
            resolve();
            await new Promise((resume) => {
              releaseDeviceAPhase3 = resume;
            });
          }
        };
      });

      // Start Device A sync -> completes Phase 1 & Phase 2, then pauses right before Phase 3.
      const syncAPromise = deviceA.syncClient.syncNow();
      await deviceAPausedBeforePhase3;
      assert.equal(phase3PausedCount, 1);

      // While Device A is suspended before Phase 3, Device B runs a complete sync (Phase 1 -> 2 -> 3).
      // Device B inserts its events at higher server_seq and writes newer snapshot watermarks.
      const syncB1 = await deviceB.syncClient.syncNow();
      assert.equal(syncB1.ok, true);
      assert.equal(syncB1.status, "synced");
      assert.equal(syncB1.acceptedCount, 2);
      assert.equal(syncB1.pendingCount, 0);

      // Resume Device A to execute its delayed Phase 3 (watermark guard prevents regressing ja:ka).
      releaseDeviceAPhase3();
      const syncA1 = await syncAPromise;
      assert.equal(syncA1.ok, true);
      assert.equal(syncA1.status, "synced");
      assert.equal(syncA1.acceptedCount, 2);
      assert.equal(syncA1.pendingCount, 0);

      // Follow-up pull on both devices ensures full cursor & snapshot convergence.
      const syncA2 = await deviceA.syncClient.syncNow();
      const syncB2 = await deviceB.syncClient.syncNow();
      assert.equal(syncA2.ok, true);
      assert.equal(syncB2.ok, true);
      assert.equal(syncA2.cursor, syncB2.cursor);
      assert.equal(syncA2.pendingCount, 0);
      assert.equal(syncB2.pendingCount, 0);

      // Server review_events has strictly 5 unique events (1 seed + 2 A + 2 B): zero lost, zero duplicated.
      const totalEventsInDb = Number(
        cluster.fixture.raw
          .prepare("SELECT COUNT(*) AS cnt FROM review_events")
          .get().cnt,
      );
      assert.equal(totalEventsInDb, 5);

      // Both devices converge bit-for-bit on all 3 entities.
      const snapsA = await deviceA.storage.getAllSnapshots();
      const snapsB = await deviceB.storage.getAllSnapshots();
      assert.equal(snapsA.length, 3);
      assert.deepEqual(snapsA, snapsB);
      assert.equal(JSON.stringify(snapsA), JSON.stringify(snapsB));

      // Shared entity `ja:ka` reflects exact seed(1) + quizA(2) + quizB(3), zero regression & zero double-count.
      const kaA = await deviceA.storage.getSnapshot("ja:ka");
      const kaB = await deviceB.storage.getSnapshot("ja:ka");
      assert.equal(kaA.state.status, "lit");
      assert.equal(kaA.state.box, 3);
      assert.equal(kaA.state.seen_count, 3);
      assert.equal(kaA.state.correct_count, 2);
      assert.equal(kaA.state.streak, 2);
      assert.deepEqual(kaB, kaA);

      // Disjoint entities from both devices exist identically on both sides.
      const interleaveB = await deviceB.storage.getSnapshot("en:interleave");
      assert.ok(interleaveB && interleaveB.state.word === "interleave");
      const kiA = await deviceA.storage.getSnapshot("ja:ki");
      assert.ok(kiA && kiA.state.seen_count === 1);

      assert.deepEqual(await deviceA.storage.readOutbox(), []);
      assert.deepEqual(await deviceB.storage.readOutbox(), []);
    } finally {
      cluster.close();
    }
  });

  it("Scenario 4: dual-token rotation (PRIMARY -> SECONDARY) and 401 rejection preserving Outbox", async () => {
    const cluster = createSyncE2eCluster();
    try {
      const deviceA = await cluster.createDevice({
        name: "device-a",
        token: PRIMARY_TOKEN,
        randomFill: 0x41,
        now: () => T0 + 200_000,
      });
      const deviceB = await cluster.createDevice({
        name: "device-b",
        token: SECONDARY_TOKEN,
        randomFill: 0x42,
        now: () => T0 + 200_000,
      });

      // 1. Primary token succeeds.
      const ev1 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:na",
        kind: "ja_kana_listen",
        payload: { source: "chart" },
        occurred_at: T0,
      });
      await deviceA.syncClient.enqueueEvent(ev1);
      const resPrimary = await deviceA.syncClient.syncNow();
      assert.equal(resPrimary.ok, true);
      assert.equal(resPrimary.status, "synced");
      assert.equal(resPrimary.pendingCount, 0);

      // 2. Rotate Device A to SECONDARY_TOKEN -> seamless sync.
      deviceA.syncClient.configure({ token: SECONDARY_TOKEN });
      const ev2 = deviceA.makeEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:na",
        kind: "ja_kana_quiz",
        payload: { correct: true },
        occurred_at: T0 + 5_000,
      });
      await deviceA.syncClient.enqueueEvent(ev2);
      const resSecondary = await deviceA.syncClient.syncNow();
      assert.equal(resSecondary.ok, true);
      assert.equal(resSecondary.status, "synced");
      assert.equal(resSecondary.pendingCount, 0);

      // 3. Invalid token -> HTTP 401, SyncClient enters error state, Outbox completely preserved.
      const ev3 = deviceA.makeEvent({
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:rotation",
        kind: "en_vocab_collect",
        payload: { word: "rotation", gloss: "scheduled secret replacement" },
        occurred_at: T0 + 10_000,
      });
      await deviceA.syncClient.enqueueEvent(ev3);
      deviceA.syncClient.configure({ token: "invalid-token-must-401" });

      const resBad = await deviceA.syncClient.syncNow();
      assert.equal(resBad.ok, false);
      assert.equal(resBad.status, "error");
      assert.equal(resBad.errorCode, "unauthorized");
      assert.equal(resBad.pendingCount, 1);

      const lastReq = cluster.requestLog.at(-1);
      assert.equal(lastReq.status, 401);

      const preservedOutbox = await deviceA.storage.readOutbox();
      assert.equal(preservedOutbox.length, 1);
      assert.deepEqual(preservedOutbox[0], ev3);

      // 4. Restore valid SECONDARY_TOKEN -> preserved Outbox flushes and syncs to Device B.
      deviceA.syncClient.configure({ token: SECONDARY_TOKEN });
      const resRecovered = await deviceA.syncClient.syncNow();
      assert.equal(resRecovered.ok, true);
      assert.equal(resRecovered.status, "synced");
      assert.equal(resRecovered.acceptedCount, 1);
      assert.equal(resRecovered.pendingCount, 0);
      assert.deepEqual(await deviceA.storage.readOutbox(), []);

      const resB = await deviceB.syncClient.syncNow();
      assert.equal(resB.ok, true);
      assert.deepEqual(
        await deviceB.storage.getAllSnapshots(),
        await deviceA.storage.getAllSnapshots(),
      );
      const rotSnap = await deviceB.storage.getSnapshot("en:rotation");
      assert.ok(rotSnap && rotSnap.state.word === "rotation");
    } finally {
      cluster.close();
    }
  });

  it("Scenario 5: over-batch-limit (65 offline events) auto-chunks into 50 + 15 batches and syncs completely", async () => {
    const cluster = createSyncE2eCluster();
    try {
      const deviceA = await cluster.createDevice({
        name: "device-a",
        randomFill: 0x51,
        now: () => T0 + 300_000,
      });
      const deviceB = await cluster.createDevice({
        name: "device-b",
        randomFill: 0x52,
        now: () => T0 + 300_000,
      });

      const TOTAL_EVENTS = 65;
      assert.ok(TOTAL_EVENTS > MAX_SYNC_BATCH_SIZE);

      const batchEvents = [];
      for (let i = 0; i < TOTAL_EVENTS; i += 1) {
        const ts = T0 + i * 1_000;
        if (i < 46) {
          batchEvents.push(
            deviceA.makeEvent({
              channel: "ja",
              entity_type: "ja_kana",
              entity_id: `ja:kana-${String(i).padStart(2, "0")}`,
              kind: i % 2 === 0 ? "ja_kana_listen" : "ja_kana_quiz",
              payload:
                i % 2 === 0
                  ? { source: "drill" }
                  : { correct: true, hint_used: false },
              occurred_at: ts,
            }),
          );
        } else {
          const wordIdx = i - 46;
          batchEvents.push(
            deviceA.makeEvent({
              channel: "en",
              entity_type: "en_vocab",
              entity_id: `en:word-${String(wordIdx).padStart(2, "0")}`,
              kind: "en_vocab_collect",
              payload: {
                word: `word-${wordIdx}`,
                clip_id: `en-clip-${String((wordIdx % 10) + 1).padStart(2, "0")}`,
              },
              occurred_at: ts,
            }),
          );
        }
      }

      const enq = await deviceA.syncClient.enqueueEvents(batchEvents);
      assert.equal(enq.ok, true);
      assert.equal(enq.pendingCount, TOTAL_EVENTS);

      const syncA = await deviceA.syncClient.syncNow();
      assert.equal(syncA.ok, true);
      assert.equal(syncA.status, "synced");
      assert.equal(syncA.batchesSent, 2);
      assert.equal(syncA.acceptedCount, TOTAL_EVENTS);
      assert.equal(syncA.pendingCount, 0);
      assert.equal(syncA.cursor, TOTAL_EVENTS);
      assert.deepEqual(await deviceA.storage.readOutbox(), []);

      // Verify exact HTTP batch chunking [50, 15] and D1 100-param budget compliance.
      const deviceARequests = cluster.requestLog.filter(
        (r) => r.device === "device-a",
      );
      assert.deepEqual(
        deviceARequests.map((r) => r.eventCount),
        [MAX_SYNC_BATCH_SIZE, TOTAL_EVENTS - MAX_SYNC_BATCH_SIZE],
      );
      assert.ok(
        cluster.fixture.maxParamsObserved <= D1_MAX_BOUND_PARAMS,
        `Expected <= ${D1_MAX_BOUND_PARAMS} bound SQL params, got ${cluster.fixture.maxParamsObserved}`,
      );

      // Device B pulls all 65 entity snapshots and matches Device A 100%.
      const syncB = await deviceB.syncClient.syncNow();
      assert.equal(syncB.ok, true);
      assert.equal(syncB.appliedSnapshots, TOTAL_EVENTS);
      assert.equal(syncB.cursor, TOTAL_EVENTS);

      const snapsA = await deviceA.storage.getAllSnapshots();
      const snapsB = await deviceB.storage.getAllSnapshots();
      assert.equal(snapsA.length, TOTAL_EVENTS);
      assert.deepEqual(snapsB, snapsA);
      assert.equal(JSON.stringify(snapsB), JSON.stringify(snapsA));
      assert.equal(SYNC_SCHEMA_VERSION, 1);
    } finally {
      cluster.close();
    }
  });
});
