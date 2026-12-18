import assert from "node:assert/strict";
import { createHmac, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createMonotonicUlidFactory,
  MAX_EVENT_TIMESTAMP_MS,
  MAX_SYNC_BATCH_SIZE,
  replayEventsByEntity,
  SYNC_SCHEMA_VERSION,
  type EnVocabEvent,
  type JaKanaEvent,
  type ReviewEvent,
  type SyncResponse,
} from "../../src/core/index.ts";
import worker, {
  buildR2AssetPath,
  buildR2CdnUrl,
  computeR2ContentHash,
  type WorkerEnv,
} from "../src/index.ts";
import { D1_MAX_BOUND_PARAMS, SqliteD1Fixture } from "./d1-sqlite-fixture.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = dirname(TEST_DIR);
const MIGRATION_PATH = join(WORKER_ROOT, "migrations", "0001_init.sql");
const R2_CORS_PATH = join(WORKER_ROOT, "r2-cors.json");

const PRIMARY_TOKEN = "koe-primary-secret-token-2026";
const SECONDARY_TOKEN = "koe-secondary-rotation-token-2026";
const T0 = Date.UTC(2026, 11, 18, 8, 0, 0, 0);

function fixedBytes(fill: number): (length: number) => Uint8Array {
  return (length: number) => new Uint8Array(length).fill(fill);
}

function createFixtureAndEnv(
  overrides: Partial<WorkerEnv> = {},
): { fixture: SqliteD1Fixture; env: WorkerEnv } {
  const fixture = new SqliteD1Fixture();
  fixture.applyMigrationFile(MIGRATION_PATH);
  const env: WorkerEnv = {
    DB: fixture,
    SYNC_TOKEN_PRIMARY: PRIMARY_TOKEN,
    SYNC_TOKEN_SECONDARY: SECONDARY_TOKEN,
    ALLOWED_ORIGINS: "https://koe.eruoo.dev",
    ...overrides,
  };
  return { fixture, env };
}

function syncRequest(
  body: unknown,
  options: {
    token?: string | null;
    origin?: string;
    method?: string;
    path?: string;
    rawBody?: string;
  } = {},
): Request {
  const headers = new Headers();
  if (options.token !== null) {
    headers.set("Authorization", `Bearer ${options.token ?? PRIMARY_TOKEN}`);
  }
  if (options.origin !== undefined) {
    headers.set("Origin", options.origin);
  }
  const method = options.method ?? "POST";
  const path = options.path ?? "/sync";
  if (method === "POST") {
    headers.set("Content-Type", "application/json");
  }
  return new Request(`https://koe-api.eruoo.dev${path}`, {
    method,
    headers,
    body:
      method === "POST"
        ? (options.rawBody ?? JSON.stringify(body))
        : undefined,
  });
}

test("worker/src runtime purity: zero node:* or nsh/* imports", () => {
  const srcDir = join(WORKER_ROOT, "src");
  const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
  assert.ok(files.length >= 5, "expected worker source modules");
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), "utf8");
    assert.doesNotMatch(
      content,
      /from\s+["'](nsh(?:\/[^"']*)?|node:[^"']+)["']/,
      `${file} must not import node:* or nsh/* modules`,
    );
  }
});

test("D1 migration 0001_init.sql is idempotent and creates expected tables & indexes", () => {
  const fixture = new SqliteD1Fixture();
  try {
    fixture.applyMigrationFile(MIGRATION_PATH);
    // Applying a second time must be a clean no-op.
    fixture.applyMigrationFile(MIGRATION_PATH);

    const tables = fixture.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name));
    assert.ok(tables.includes("review_events"));
    assert.ok(tables.includes("entity_snapshots"));

    const indexes = fixture.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name));
    assert.ok(indexes.includes("idx_review_events_entity_order"));
    assert.ok(indexes.includes("idx_review_events_entity_seq"));
    assert.ok(indexes.includes("idx_entity_snapshots_last_seq"));
  } finally {
    fixture.close();
  }
});

test("GET /health, HEAD /health, 405 method guards, and 404 unknown route", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const healthRes = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/health", { method: "GET" }),
      env,
    );
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("Cache-Control"), "no-store");
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      service: string;
      schema_version: number;
      timestamp: number;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, "koe-api");
    assert.equal(healthJson.schema_version, SYNC_SCHEMA_VERSION);
    assert.equal(typeof healthJson.timestamp, "number");

    const headRes = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/health", { method: "HEAD" }),
      env,
    );
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const badHealthMethod = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/health", { method: "POST" }),
      env,
    );
    assert.equal(badHealthMethod.status, 405);

    const badSyncMethod = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/sync", { method: "GET" }),
      env,
    );
    assert.equal(badSyncMethod.status, 405);

    const notFound = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/unknown", { method: "GET" }),
      env,
    );
    assert.equal(notFound.status, 404);
  } finally {
    fixture.close();
  }
});

test("POST /sync happy path: 2-batch budget, deterministic JA/EN replay, and incremental downlink cursor", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x11) });
    const jaEvents: JaKanaEvent[] = [
      {
        event_id: ulid(T0),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_listen",
        payload: { source: "chart" },
        occurred_at: T0,
      },
      {
        event_id: ulid(T0 + 5_000),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: "ja:a",
        kind: "ja_kana_quiz",
        payload: { correct: true },
        occurred_at: T0 + 5_000,
      },
    ];
    const enEvents: EnVocabEvent[] = [
      {
        event_id: ulid(T0 + 10_000),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:resilient",
        kind: "en_vocab_collect",
        payload: { word: "resilient", clip_id: "clip-01", gloss: "able to recover" },
        occurred_at: T0 + 10_000,
      },
      {
        event_id: ulid(T0 + 20_000),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "en",
        entity_type: "en_vocab",
        entity_id: "en:resilient",
        kind: "en_vocab_review",
        payload: { rating: "good" },
        occurred_at: T0 + 20_000,
      },
    ];

    const batchEvents: ReviewEvent[] = [...jaEvents, ...enEvents];
    const res = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: batchEvents }),
      env,
    );
    assert.equal(res.status, 200);
    // Strict 2-batch architecture (Phase 1 + Phase 3).
    assert.equal(fixture.batchCallCount, 2);
    assert.ok(fixture.maxParamsObserved <= D1_MAX_BOUND_PARAMS);

    const body = (await res.json()) as SyncResponse;
    assert.deepEqual(
      body.accepted_event_ids,
      batchEvents.map((e) => e.event_id),
    );
    assert.equal(body.cursor, 4);
    assert.equal(body.server_seq, 4);
    assert.equal(body.snapshots.length, 2);

    // Compare against direct src/core deterministic replay.
    const expected = replayEventsByEntity(batchEvents, {
      "ja:a": 2,
      "en:resilient": 4,
    });
    const byId = new Map(body.snapshots.map((s) => [s.entity_id, s]));
    for (const exp of expected) {
      assert.deepEqual(byId.get(exp.entity_id), exp);
    }

    // Second device pulls from cursor 0 with empty events -> single read-only batch.
    fixture.batchCallCount = 0;
    const pull1 = await worker.fetch(
      syncRequest({ device_id: "android-1", cursor: 0, events: [] }),
      env,
    );
    assert.equal(pull1.status, 200);
    assert.equal(fixture.batchCallCount, 1);
    const pull1Body = (await pull1.json()) as SyncResponse;
    assert.deepEqual(pull1Body.accepted_event_ids, []);
    assert.deepEqual(
      pull1Body.snapshots.map((s) => [s.entity_id, s.last_seq]),
      [
        ["ja:a", 2],
        ["en:resilient", 4],
      ],
    );
    assert.equal(pull1Body.cursor, 4);
    assert.equal(pull1Body.server_seq, 4);

    // Subsequent pull at cursor 4 returns empty delta and preserves cursor.
    const pull2 = await worker.fetch(
      syncRequest({ device_id: "android-1", cursor: pull1Body.cursor, events: [] }),
      env,
    );
    assert.equal(pull2.status, 200);
    const pull2Body = (await pull2.json()) as SyncResponse;
    assert.deepEqual(pull2Body.snapshots, []);
    assert.equal(pull2Body.cursor, 4);
    assert.equal(pull2Body.server_seq, 4);
  } finally {
    fixture.close();
  }
});

test("POST /sync request validation: max 50 batch size succeeds under D1 100-param cap; invalid requests return 400", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x22) });
    const makeBatch = (count: number): JaKanaEvent[] =>
      Array.from({ length: count }, (_, i) => ({
        event_id: ulid(T0 + i * 1000),
        device_id: "mac-1",
        schema_version: SYNC_SCHEMA_VERSION,
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: `ja:k-${i}`,
        kind: "ja_kana_listen",
        payload: { source: "drill" },
        occurred_at: T0 + i * 1000,
      }));

    // 50 events across 50 distinct entities must pass and stay <= 100 SQL bound params.
    const maxBatch = makeBatch(MAX_SYNC_BATCH_SIZE);
    const okRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: maxBatch }),
      env,
    );
    assert.equal(okRes.status, 200);
    assert.ok(
      fixture.maxParamsObserved <= D1_MAX_BOUND_PARAMS,
      `expected <= ${D1_MAX_BOUND_PARAMS} params, got ${fixture.maxParamsObserved}`,
    );
    const okBody = (await okRes.json()) as SyncResponse;
    assert.equal(okBody.accepted_event_ids.length, MAX_SYNC_BATCH_SIZE);
    assert.equal(okBody.snapshots.length, MAX_SYNC_BATCH_SIZE);

    // 51 events -> 400 BATCH_TOO_LARGE
    const tooLargeRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: makeBatch(MAX_SYNC_BATCH_SIZE + 1) }),
      env,
    );
    assert.equal(tooLargeRes.status, 400);
    const tooLargeJson = (await tooLargeRes.json()) as { error: { code: string } };
    assert.equal(tooLargeJson.error.code, "BATCH_TOO_LARGE");

    // Malformed JSON -> 400 INVALID_JSON
    const badJsonRes = await worker.fetch(
      syncRequest(null, { rawBody: "{not-json" }),
      env,
    );
    assert.equal(badJsonRes.status, 400);
    const badJson = (await badJsonRes.json()) as { error: { code: string } };
    assert.equal(badJson.error.code, "INVALID_JSON");

    // Out-of-range timestamp -> 400 INVALID_EVENT
    const badTsRes = await worker.fetch(
      syncRequest({
        device_id: "mac-1",
        cursor: 0,
        events: [
          {
            ...maxBatch[0],
            event_id: ulid(T0 + 999_000),
            occurred_at: MAX_EVENT_TIMESTAMP_MS + 1,
          },
        ],
      }),
      env,
    );
    assert.equal(badTsRes.status, 400);
    const badTsJson = (await badTsRes.json()) as { error: { code: string } };
    assert.equal(badTsJson.error.code, "INVALID_EVENT");

    // Hostile non-coercible JSON payload `{ toString: 1 }` -> clean 400 INVALID_EVENT without 500
    const hostileRes = await worker.fetch(
      syncRequest({
        device_id: "mac-1",
        cursor: 0,
        events: [
          {
            event_id: ulid(T0 + 1_000_000),
            device_id: "mac-1",
            schema_version: { toString: 1 },
            channel: "ja",
            entity_type: "ja_kana",
            entity_id: "ja:a",
            kind: "ja_kana_listen",
            payload: {},
            occurred_at: T0,
          },
        ],
      }),
      env,
    );
    assert.equal(hostileRes.status, 400);
    const hostileJson = (await hostileRes.json()) as { error: { code: string } };
    assert.equal(hostileJson.error.code, "INVALID_EVENT");
  } finally {
    fixture.close();
  }
});

test("Idempotent retry keeps event_id in accepted_event_ids and advances cursor cleanly across AUTOINCREMENT gaps", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x33) });
    const event1: JaKanaEvent = {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:i",
      kind: "ja_kana_quiz",
      payload: { correct: true, hint_used: false },
      occurred_at: T0,
    };

    const res1 = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [event1] }),
      env,
    );
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as SyncResponse;
    assert.deepEqual(body1.accepted_event_ids, [event1.event_id]);
    assert.equal(body1.cursor, 1);
    assert.equal(body1.server_seq, 1);

    // Retry identical event with reversed payload property insertion order.
    const event1ReorderedPayload: JaKanaEvent = {
      ...event1,
      payload: { hint_used: false, correct: true },
    };
    const retryRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [event1ReorderedPayload] }),
      env,
    );
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as SyncResponse;
    assert.deepEqual(retryBody.accepted_event_ids, [event1.event_id]);
    assert.deepEqual(retryBody.snapshots, []);
    assert.equal(retryBody.cursor, 1);

    // Verify no duplicate row was stored.
    const countRow = fixture.raw
      .prepare("SELECT COUNT(*) AS cnt FROM review_events")
      .get() as { cnt: number };
    assert.equal(Number(countRow.cnt), 1);

    // Next new event receives a gapped server_seq (e.g. 3 because INSERT OR IGNORE consumed seq 2).
    const event2: JaKanaEvent = {
      event_id: ulid(T0 + 5_000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:u",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 5_000,
    };
    const res2 = await worker.fetch(
      syncRequest({ device_id: "android-1", cursor: 0, events: [event2] }),
      env,
    );
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as SyncResponse;
    assert.ok(
      body2.server_seq >= 3,
      `expected AUTOINCREMENT gap (server_seq >= 3), got ${body2.server_seq}`,
    );

    // Device 1 at cursor 1 pulls across the gap and must receive ja:u without losing data.
    const pullAfterGap = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [] }),
      env,
    );
    assert.equal(pullAfterGap.status, 200);
    const gapBody = (await pullAfterGap.json()) as SyncResponse;
    assert.equal(gapBody.snapshots.length, 1);
    assert.equal(gapBody.snapshots[0].entity_id, "ja:u");
    assert.equal(gapBody.snapshots[0].last_seq, body2.server_seq);
    assert.equal(gapBody.cursor, body2.server_seq);
  } finally {
    fixture.close();
  }
});

test("Cross-batch conflicting event_id is rejected with 409 and leaves no partial writes", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x44) });
    const original: JaKanaEvent = {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:e",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0,
    };
    const initRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [original] }),
      env,
    );
    assert.equal(initRes.status, 200);

    // 1. Single-event cross-batch conflict (same event_id, altered payload).
    const tampered: JaKanaEvent = {
      ...original,
      payload: { correct: false },
    };
    const conflict1 = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [tampered] }),
      env,
    );
    assert.equal(conflict1.status, 409);
    const conflict1Body = (await conflict1.json()) as {
      error: { code: string; event_id: string };
    };
    assert.equal(conflict1Body.error.code, "CONFLICTING_EVENT_ID");
    assert.equal(conflict1Body.error.event_id, original.event_id);

    // 2. Mixed batch [brandNewEvent, conflictingEvent] must reject AND clean up brandNewEvent.
    const brandNew: JaKanaEvent = {
      event_id: ulid(T0 + 2_000),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:o",
      kind: "ja_kana_listen",
      payload: { source: "chart" },
      occurred_at: T0 + 2_000,
    };
    const conflict2 = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [brandNew, tampered] }),
      env,
    );
    assert.equal(conflict2.status, 409);

    const remainingIds = fixture.raw
      .prepare("SELECT event_id FROM review_events ORDER BY server_seq ASC")
      .all()
      .map((r) => String(r.event_id));
    assert.deepEqual(remainingIds, [original.event_id]);

    // 3. Entity type mismatch on existing entity_id must return 409 and clean up.
    const wrongType: EnVocabEvent = {
      event_id: ulid(T0 + 3_000),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "ja:e",
      kind: "en_vocab_collect",
      payload: { word: "oops" },
      occurred_at: T0 + 3_000,
    };
    const mismatchRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [wrongType] }),
      env,
    );
    assert.equal(mismatchRes.status, 409);
    const mismatchBody = (await mismatchRes.json()) as { error: { code: string } };
    assert.equal(mismatchBody.error.code, "ENTITY_TYPE_MISMATCH");

    const stillOnlyOriginal = fixture.raw
      .prepare("SELECT event_id FROM review_events ORDER BY server_seq ASC")
      .all()
      .map((r) => String(r.event_id));
    assert.deepEqual(stillOnlyOriginal, [original.event_id]);
  } finally {
    fixture.close();
  }
});

test("Out-of-order concurrent Phase 3 snapshot writes never overwrite newer last_seq watermark", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x55) });
    const event1: JaKanaEvent = {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0,
    };
    const event2: JaKanaEvent = {
      event_id: ulid(T0 + 60_000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:ka",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 60_000,
    };

    let releaseReq1Phase3!: () => void;
    const req1PausedBeforePhase3 = new Promise<void>((resolve) => {
      fixture.onBeforeBatch = async (ctx) => {
        // Batch #2 is Request 1's Phase 3 (upsert snapshot with last_seq = 1).
        // Pause it so Request 2 completes Phase 1 + Phase 3 (last_seq = 2) first!
        if (ctx.batchIndex === 2) {
          resolve();
          await new Promise<void>((resume) => {
            releaseReq1Phase3 = resume;
          });
        }
      };
    });

    const req1Promise = worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [event1] }),
      env,
    );
    await req1PausedBeforePhase3;

    // Request 2 runs completely while Request 1 is paused before Phase 3.
    const req2Res = await worker.fetch(
      syncRequest({ device_id: "android-1", cursor: 0, events: [event2] }),
      env,
    );
    assert.equal(req2Res.status, 200);
    const req2Body = (await req2Res.json()) as SyncResponse;
    assert.equal(req2Body.snapshots.length, 1);
    assert.equal(req2Body.snapshots[0].last_seq, 2);
    assert.equal(req2Body.snapshots[0].channel, "ja");
    if (req2Body.snapshots[0].channel === "ja") {
      assert.equal(req2Body.snapshots[0].state.box, 2);
      assert.equal(req2Body.snapshots[0].state.correct_count, 2);
    }

    // Now resume Request 1's stale Phase 3 (which carries last_seq = 1, box = 1).
    releaseReq1Phase3();
    const req1Res = await req1Promise;
    assert.equal(req1Res.status, 200);

    // Authoritative snapshot in entity_snapshots must remain last_seq = 2, box = 2!
    const storedRow = fixture.raw
      .prepare("SELECT snapshot_json, last_seq FROM entity_snapshots WHERE entity_id = ?")
      .get("ja:ka") as { snapshot_json: string; last_seq: number };
    assert.equal(Number(storedRow.last_seq), 2);
    const parsedSnap = JSON.parse(storedRow.snapshot_json) as {
      last_seq: number;
      state: { box: number; correct_count: number };
    };
    assert.equal(parsedSnap.last_seq, 2);
    assert.equal(parsedSnap.state.box, 2);
    assert.equal(parsedSnap.state.correct_count, 2);
  } finally {
    fixture.close();
  }
});

test("Bearer auth supports primary/secondary token rotation, rejects invalid/missing tokens with 401, and invokes crypto.subtle.timingSafeEqual when present", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    // Primary token works
    const primaryRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: PRIMARY_TOKEN }),
      env,
    );
    assert.equal(primaryRes.status, 200);

    // Secondary rotation token works
    const secondaryRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: SECONDARY_TOKEN }),
      env,
    );
    assert.equal(secondaryRes.status, 200);

    // Missing token -> 401
    const missingRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: null }),
      env,
    );
    assert.equal(missingRes.status, 401);
    assert.match(missingRes.headers.get("WWW-Authenticate") ?? "", /^Bearer\b/);

    // Wrong token (different length & same length) -> 401
    for (const badToken of ["wrong", "x".repeat(PRIMARY_TOKEN.length)]) {
      const badRes = await worker.fetch(
        syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: badToken }),
        env,
      );
      assert.equal(badRes.status, 401);
    }

    // Non-Bearer scheme -> 401
    const basicRes = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/sync", {
        method: "POST",
        headers: {
          Authorization: `Basic ${PRIMARY_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ device_id: "mac-1", cursor: 0, events: [] }),
      }),
      env,
    );
    assert.equal(basicRes.status, 401);

    // Unconfigured tokens -> fail-closed 503
    const unconfiguredRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: PRIMARY_TOKEN }),
      { ...env, SYNC_TOKEN_PRIMARY: "", SYNC_TOKEN_SECONDARY: "" },
    );
    assert.equal(unconfiguredRes.status, 503);

    // Simulate Cloudflare Workers `crypto.subtle.timingSafeEqual` and verify it is invoked.
    let timingSafeCalls = 0;
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
    };
    const previous = subtle.timingSafeEqual;
    subtle.timingSafeEqual = (a, b) => {
      timingSafeCalls += 1;
      const viewA = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const viewB = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      return nodeTimingSafeEqual(viewA, viewB);
    };
    try {
      const workersRes = await worker.fetch(
        syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: SECONDARY_TOKEN }),
        env,
      );
      assert.equal(workersRes.status, 200);
      // Both primary and secondary slots must be evaluated (no short-circuit).
      assert.equal(timingSafeCalls, 2);
    } finally {
      if (previous === undefined) {
        delete subtle.timingSafeEqual;
      } else {
        subtle.timingSafeEqual = previous;
      }
    }
  } finally {
    fixture.close();
  }
});

test("Strict CORS enforces allowed origins, local dev opt-in, OPTIONS preflight, and native no-Origin requests", async () => {
  const { fixture, env } = createFixtureAndEnv({
    DEV_ALLOWED_ORIGINS: "http://localhost:5173, http://127.0.0.1:8787",
  });
  try {
    // Allowed production origin preflight (no Authorization required)
    const preflightOk = await worker.fetch(
      new Request("https://koe-api.eruoo.dev/sync", {
        method: "OPTIONS",
        headers: {
          Origin: "https://koe.eruoo.dev",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
      }),
      env,
    );
    assert.equal(preflightOk.status, 204);
    assert.equal(
      preflightOk.headers.get("Access-Control-Allow-Origin"),
      "https://koe.eruoo.dev",
    );
    assert.equal(preflightOk.headers.get("Vary"), "Origin");

    // Configured local dev origin allowed on POST /sync
    const devSync = await worker.fetch(
      syncRequest(
        { device_id: "web-dev", cursor: 0, events: [] },
        { origin: "http://localhost:5173" },
      ),
      env,
    );
    assert.equal(devSync.status, 200);
    assert.equal(
      devSync.headers.get("Access-Control-Allow-Origin"),
      "http://localhost:5173",
    );

    // Disallowed origins rejected with 403 and zero ACAO header
    for (const evilOrigin of [
      "https://evil.example",
      "https://koe.eruoo.dev.evil.com",
      "http://localhost:9999",
      "null",
    ]) {
      const evilOptions = await worker.fetch(
        new Request("https://koe-api.eruoo.dev/sync", {
          method: "OPTIONS",
          headers: { Origin: evilOrigin },
        }),
        env,
      );
      assert.equal(evilOptions.status, 403, `OPTIONS must deny ${evilOrigin}`);
      assert.equal(evilOptions.headers.get("Access-Control-Allow-Origin"), null);

      const evilPost = await worker.fetch(
        syncRequest(
          { device_id: "evil", cursor: 0, events: [] },
          { origin: evilOrigin },
        ),
        env,
      );
      assert.equal(evilPost.status, 403, `POST /sync must deny ${evilOrigin}`);
      assert.equal(evilPost.headers.get("Access-Control-Allow-Origin"), null);
    }

    // Native client without Origin header succeeds without ACAO header
    const nativeRes = await worker.fetch(
      syncRequest({ device_id: "macos-app", cursor: 0, events: [] }),
      env,
    );
    assert.equal(nativeRes.status, 200);
    assert.equal(nativeRes.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(nativeRes.headers.get("Vary"), "Origin");
  } finally {
    fixture.close();
  }
});

test("R2 CORS config and HMAC-SHA256 anti-enumeration path helper: determinism & salt isolation", async () => {
  // Verify worker/r2-cors.json conforms to required read/range/expose policy.
  const corsDoc = JSON.parse(readFileSync(R2_CORS_PATH, "utf8")) as {
    rules: Array<{
      id: string;
      allowed: { origins: string[]; methods: string[]; headers: string[] };
      exposeHeaders: string[];
      maxAgeSeconds: number;
    }>;
  };
  assert.equal(corsDoc.rules.length, 1);
  const rule = corsDoc.rules[0];
  assert.ok(rule.allowed.origins.includes("https://koe.eruoo.dev"));
  assert.ok(rule.allowed.origins.includes("http://localhost:5173"));
  assert.deepEqual(rule.allowed.methods, ["GET", "HEAD"]);
  assert.deepEqual(rule.allowed.headers, ["Range", "If-Range"]);
  assert.deepEqual(rule.exposeHeaders, [
    "Accept-Ranges",
    "Content-Range",
    "Content-Length",
    "ETag",
  ]);

  // Verify HMAC-SHA256(salt, id + ":" + version) matches independent Node crypto reference.
  const saltA = "salt-alpha-secret";
  const saltB = "salt-beta-secret";
  const expectedHex = createHmac("sha256", saltA)
    .update("en-clip-001:1")
    .digest("hex");

  const hash1 = await computeR2ContentHash(saltA, "en-clip-001", 1);
  const hash2 = await computeR2ContentHash(saltA, "en-clip-001", "1");
  assert.equal(hash1, expectedHex);
  assert.equal(hash2, expectedHex);
  assert.equal(hash1.length, 64);

  // Different salt, id, or version must yield distinct hashes.
  const hashDiffSalt = await computeR2ContentHash(saltB, "en-clip-001", 1);
  const hashDiffId = await computeR2ContentHash(saltA, "en-clip-002", 1);
  const hashDiffVersion = await computeR2ContentHash(saltA, "en-clip-001", 2);
  assert.notEqual(hashDiffSalt, hash1);
  assert.notEqual(hashDiffId, hash1);
  assert.notEqual(hashDiffVersion, hash1);

  // Full path & CDN URL building
  const objectKey = await buildR2AssetPath({
    salt: saltA,
    id: "en-clip-001",
    version: 1,
    prefix: "en/clips",
    filename: "audio.m4a",
  });
  assert.equal(objectKey, `en/clips/${expectedHex}/audio.m4a`);
  assert.equal(
    buildR2CdnUrl(objectKey),
    `https://koe-cdn.eruoo.dev/en/clips/${expectedHex}/audio.m4a`,
  );

  // Path traversal rejected
  await assert.rejects(
    () =>
      buildR2AssetPath({
        salt: saltA,
        id: "en-clip-001",
        version: 1,
        prefix: "../secret",
      }),
    RangeError,
  );
  await assert.rejects(
    () =>
      buildR2AssetPath({
        salt: saltA,
        id: "en-clip-001",
        version: 1,
        filename: "../audio.m4a",
      }),
    RangeError,
  );
});
