import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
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
  handleFetch,
  type HandleFetchOptions,
  type WorkerEnv,
} from "../src/index.ts";
import {
  D1_MAX_BOUND_PARAMS,
  installNodeTimingSafeEqual,
  SqliteD1Fixture,
  type TimingSafeEqualGuard,
} from "./d1-sqlite-fixture.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = dirname(TEST_DIR);
const MIGRATION_PATH = join(WORKER_ROOT, "migrations", "0001_init.sql");
const R2_CORS_PATH = join(WORKER_ROOT, "r2-cors.json");

const PRIMARY_TOKEN = "koe-primary-secret-token-2026";
const SECONDARY_TOKEN = "koe-secondary-rotation-token-2026";
const T0 = Date.UTC(2026, 11, 18, 8, 0, 0, 0);

let timingSafeGuard!: TimingSafeEqualGuard;

before(() => {
  timingSafeGuard = installNodeTimingSafeEqual();
});

after(() => {
  timingSafeGuard.restore();
});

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

function callWorker(
  request: Request,
  env: WorkerEnv,
  options?: HandleFetchOptions,
): Promise<Response> {
  return options ? handleFetch(request, env, undefined, options) : worker.fetch(request, env);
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

test("D1 migration 0001_init.sql is idempotent and creates expected tables, indexes, and triggers", () => {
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

    const triggers = fixture.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name));
    assert.ok(triggers.includes("trg_review_events_conflict_guard"));
    assert.ok(triggers.includes("trg_review_events_entity_type_guard"));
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

test("POST /sync request validation: max 50 batch size succeeds under D1 100-param cap; invalid requests & unknown top-level event fields (R4) return 400", async () => {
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

    // Regression R4: brand-new event with unknown top-level field (e.g. `extra: 1`)
    // must be rejected as 400 INVALID_EVENT, never inserted or misreported as 409.
    const extraEventId = ulid(T0 + 1_100_000);
    const extraFieldRes = await worker.fetch(
      syncRequest({
        device_id: "mac-1",
        cursor: 0,
        events: [
          {
            event_id: extraEventId,
            device_id: "mac-1",
            schema_version: SYNC_SCHEMA_VERSION,
            channel: "ja",
            entity_type: "ja_kana",
            entity_id: "ja:extra-check",
            kind: "ja_kana_listen",
            payload: { source: "chart" },
            occurred_at: T0 + 1_100_000,
            extra: 1,
          },
        ],
      }),
      env,
    );
    assert.equal(extraFieldRes.status, 400);
    const extraFieldJson = (await extraFieldRes.json()) as { error: { code: string } };
    assert.equal(extraFieldJson.error.code, "INVALID_EVENT");
    const extraStored = fixture.raw
      .prepare("SELECT event_id FROM review_events WHERE event_id = ?")
      .get(extraEventId);
    assert.equal(extraStored, undefined);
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

    // Next new event receives a gapped server_seq (e.g. 3 because ON CONFLICT DO NOTHING consumed seq 2).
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

test("Regression R1: cross-batch & mixed-batch conflicts roll back atomically inside Phase 1 without deleting concurrent accepted events", async () => {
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

    // 2. Mixed batch [newEventB, tamperedA] rolls back atomically inside SQLite Phase 1
    // (zero compensating DELETE), so a concurrent Request B submitting newEventB can
    // never observe an uncommitted write or lose its accepted event.
    const eventB: JaKanaEvent = {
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

    const executedSql: string[] = [];
    const origPrepare = fixture.prepare.bind(fixture);
    fixture.prepare = (query: string) => {
      executedSql.push(query);
      return origPrepare(query);
    };

    let releaseMixedPhase1!: () => void;
    const mixedPausedBeforePhase1 = new Promise<void>((resolve) => {
      let intercepted = false;
      fixture.onBeforeBatch = async (ctx) => {
        if (
          !intercepted &&
          ctx.statements.some((s) => s.params.includes(tampered.event_id))
        ) {
          intercepted = true;
          resolve();
          await new Promise<void>((resume) => {
            releaseMixedPhase1 = resume;
          });
        }
      };
    });

    const reqAPromise = worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [eventB, tampered] }),
      env,
    );
    await mixedPausedBeforePhase1;

    // Concurrent Request B submits eventB cleanly while Request A is about to run Phase 1.
    const reqBRes = await worker.fetch(
      syncRequest({ device_id: "android-1", cursor: 0, events: [eventB] }),
      env,
    );
    assert.equal(reqBRes.status, 200);
    const reqBBody = (await reqBRes.json()) as SyncResponse;
    assert.deepEqual(reqBBody.accepted_event_ids, [eventB.event_id]);

    // Resume Request A: Phase 1 rolls back on `tampered`, returns 409, never deletes eventB.
    releaseMixedPhase1();
    const reqARes = await reqAPromise;
    assert.equal(reqARes.status, 409);
    const reqABody = (await reqARes.json()) as { error: { code: string } };
    assert.equal(reqABody.error.code, "CONFLICTING_EVENT_ID");

    // Verify ZERO DELETE statements were ever issued.
    assert.equal(
      executedSql.some((sql) => /^\s*DELETE\b/i.test(sql)),
      false,
      "Phase 1 must rely on transactional rollback, never compensating DELETE",
    );

    // Verify eventB and its snapshot are completely intact after Request A's 409!
    const storedEventIds = fixture.raw
      .prepare("SELECT event_id FROM review_events ORDER BY server_seq ASC")
      .all()
      .map((r) => String(r.event_id));
    assert.deepEqual(storedEventIds, [original.event_id, eventB.event_id]);
    const snapO = fixture.raw
      .prepare("SELECT entity_id FROM entity_snapshots WHERE entity_id = ?")
      .get("ja:o") as { entity_id: string } | undefined;
    assert.equal(snapO?.entity_id, "ja:o");

    // 3. Pure mixed-batch rollback with no concurrent Request B leaves zero orphan rows.
    const eventC: JaKanaEvent = {
      event_id: ulid(T0 + 2_500),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:orphan-check",
      kind: "ja_kana_listen",
      payload: { source: "drill" },
      occurred_at: T0 + 2_500,
    };
    const conflictOnly = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [eventC, tampered] }),
      env,
    );
    assert.equal(conflictOnly.status, 409);
    const orphanRow = fixture.raw
      .prepare("SELECT event_id FROM review_events WHERE event_id = ?")
      .get(eventC.event_id);
    assert.equal(orphanRow, undefined);

    // 4. Entity type mismatch on existing entity_id (new event_id) returns 409 and rolls back.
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
      syncRequest({ device_id: "mac-1", cursor: 1, events: [eventC, wrongType] }),
      env,
    );
    assert.equal(mismatchRes.status, 409);
    const mismatchBody = (await mismatchRes.json()) as { error: { code: string } };
    assert.equal(mismatchBody.error.code, "ENTITY_TYPE_MISMATCH");

    const stillStoredIds = fixture.raw
      .prepare("SELECT event_id FROM review_events ORDER BY server_seq ASC")
      .all()
      .map((r) => String(r.event_id));
    assert.deepEqual(stillStoredIds, [original.event_id, eventB.event_id]);

    // 5. Duplicate event_id with altered channel/entity_type deterministically returns CONFLICTING_EVENT_ID.
    const dupWrongType: EnVocabEvent = {
      event_id: original.event_id,
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "en",
      entity_type: "en_vocab",
      entity_id: "ja:e",
      kind: "en_vocab_collect",
      payload: { word: "dup-conflict" },
      occurred_at: T0,
    };
    const dupWrongTypeRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [dupWrongType] }),
      env,
    );
    assert.equal(dupWrongTypeRes.status, 409);
    const dupWrongTypeBody = (await dupWrongTypeRes.json()) as { error: { code: string } };
    assert.equal(dupWrongTypeBody.error.code, "CONFLICTING_EVENT_ID");
  } finally {
    fixture.close();
  }
});

test("Out-of-order concurrent Phase 3 snapshot writes for same entity never overwrite newer last_seq watermark", async () => {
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
        if (ctx.batchIndex === 2) {
          resolve();
          await new Promise<void>((resume) => {
            releaseReq1Phase3 = resume;
          });
        }
      };
    });

    const req1Promise = callWorker(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [event1] }),
      env,
      { now: () => T0 },
    );
    await req1PausedBeforePhase3;

    // Request 2 runs completely while Request 1 is paused before Phase 3.
    const req2Res = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 0, events: [event2] }),
      env,
      { now: () => T0 + 10 },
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

test("Regression R2a: cross-entity out-of-order Phase 3 completion holds safe cursor so no entity is permanently skipped", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x66) });
    // First materialize an earlier entity `ja:z` at server_seq = 1 so we also verify
    // safe partial advancement up to `< min_pending_seq`.
    const eventZ: JaKanaEvent = {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:z",
      kind: "ja_kana_listen",
      payload: { source: "chart" },
      occurred_at: T0,
    };
    const resZ = await callWorker(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [eventZ] }),
      env,
      { now: () => T0 },
    );
    assert.equal(resZ.status, 200);
    assert.equal(((await resZ.json()) as SyncResponse).cursor, 1);

    // Now Request A writes entity `ja:a` (server_seq = 2) and pauses before Phase 3.
    const eventA: JaKanaEvent = {
      event_id: ulid(T0 + 1_000),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:a",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 1_000,
    };
    const eventB: JaKanaEvent = {
      event_id: ulid(T0 + 2_000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:b",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 2_000,
    };

    let releaseReqAPhase3!: () => void;
    const reqAPausedBeforePhase3 = new Promise<void>((resolve) => {
      let paused = false;
      fixture.onBeforeBatch = async (ctx) => {
        if (
          !paused &&
          ctx.statements.some(
            (s) =>
              s.sql.includes("INSERT INTO entity_snapshots") &&
              s.params[0] === "ja:a",
          )
        ) {
          paused = true;
          resolve();
          await new Promise<void>((resume) => {
            releaseReqAPhase3 = resume;
          });
        }
      };
    });

    const reqAPromise = callWorker(
      syncRequest({ device_id: "mac-1", cursor: 1, events: [eventA] }),
      env,
      { now: () => T0 + 1_000 },
    );
    await reqAPausedBeforePhase3;

    // While Request A (server_seq = 2) is paused before Phase 3, Request B writes `ja:b` (server_seq = 3)
    // and completes Phase 3. Safe downlink must advance cursor only to 1 (ja:z), NOT 3!
    const reqBRes = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 0, events: [eventB] }),
      env,
      { now: () => T0 + 1_050 },
    );
    assert.equal(reqBRes.status, 200);
    const reqBBody = (await reqBRes.json()) as SyncResponse;
    assert.deepEqual(reqBBody.accepted_event_ids, [eventB.event_id]);
    assert.deepEqual(
      reqBBody.snapshots.map((s) => [s.entity_id, s.last_seq]),
      [["ja:z", 1]],
    );
    assert.equal(reqBBody.cursor, 1);
    assert.equal(reqBBody.server_seq, 3);

    // Pull-only sync while Request A is still paused must obey the exact same safe cursor rule.
    const midPull = await callWorker(
      syncRequest({ device_id: "android-1", cursor: reqBBody.cursor, events: [] }),
      env,
      { now: () => T0 + 1_100 },
    );
    assert.equal(midPull.status, 200);
    const midPullBody = (await midPull.json()) as SyncResponse;
    assert.deepEqual(midPullBody.snapshots, []);
    assert.equal(midPullBody.cursor, 1);

    // Resume Request A so `ja:a` (last_seq = 2) is materialized.
    releaseReqAPhase3();
    const reqARes = await reqAPromise;
    assert.equal(reqARes.status, 200);

    // Device B pulls from its previously returned cursor (1) -> receives BOTH ja:a(2) and ja:b(3)!
    const finalPull = await callWorker(
      syncRequest({ device_id: "android-1", cursor: reqBBody.cursor, events: [] }),
      env,
      { now: () => T0 + 1_200 },
    );
    assert.equal(finalPull.status, 200);
    const finalBody = (await finalPull.json()) as SyncResponse;
    assert.deepEqual(
      finalBody.snapshots.map((s) => [s.entity_id, s.last_seq]),
      [
        ["ja:a", 2],
        ["ja:b", 3],
      ],
    );
    assert.equal(finalBody.cursor, 3);
    assert.equal(finalBody.server_seq, 3);
  } finally {
    fixture.close();
  }
});

test("Regression R2b: automatic recovery materializes orphaned Phase 3 failures on subsequent pull-only and upload syncs", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x77) });

    // --- Part 1: Phase 3 failure recovered by pull-only sync ---
    const eventA: JaKanaEvent = {
      event_id: ulid(T0),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:recover-pull",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0,
    };
    const eventB: JaKanaEvent = {
      event_id: ulid(T0 + 100),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:after-failure",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 100,
    };

    // Inject transient D1 failure during Request A's Phase 3.
    let failOnce = true;
    fixture.onBeforeBatch = (ctx) => {
      if (
        failOnce &&
        ctx.statements.some((s) => s.sql.includes("INSERT INTO entity_snapshots"))
      ) {
        failOnce = false;
        throw new Error("Simulated D1 Phase 3 transient failure");
      }
    };

    const failedRes = await callWorker(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [eventA] }),
      env,
      { now: () => T0 },
    );
    assert.equal(failedRes.status, 500);
    // Event A is persisted in review_events, but has no snapshot yet.
    const snapBefore = fixture.raw
      .prepare("SELECT entity_id FROM entity_snapshots WHERE entity_id = ?")
      .get("ja:recover-pull");
    assert.equal(snapBefore, undefined);

    // Another device uploads eventB immediately (within grace window): safe cursor stays 0.
    const resB = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 0, events: [eventB] }),
      env,
      { now: () => T0 + 100 },
    );
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as SyncResponse;
    assert.deepEqual(bodyB.snapshots, []);
    assert.equal(bodyB.cursor, 0);

    // Once past the 5s recovery grace window, a pull-only sync recovers `ja:recover-pull`
    // and unblocks both snapshots cleanly within <= 2 DB.batch calls (Regression R6)!
    fixture.batchCallCount = 0;
    const pullRecovered = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 0, events: [] }),
      env,
      { now: () => T0 + 6_000 },
    );
    assert.equal(pullRecovered.status, 200);
    assert.equal(
      fixture.batchCallCount,
      2,
      "pull-only stale recovery must stay strictly within 2 DB.batch calls",
    );
    assert.ok(fixture.maxParamsObserved <= D1_MAX_BOUND_PARAMS);
    const pullRecoveredBody = (await pullRecovered.json()) as SyncResponse;
    assert.deepEqual(
      pullRecoveredBody.snapshots.map((s) => [s.entity_id, s.last_seq]),
      [
        ["ja:recover-pull", 1],
        ["ja:after-failure", 2],
      ],
    );
    assert.equal(pullRecoveredBody.cursor, 2);

    // --- Part 2: Phase 3 failure recovered by subsequent upload sync ---
    const eventC: JaKanaEvent = {
      event_id: ulid(T0 + 10_000),
      device_id: "mac-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:recover-upload",
      kind: "ja_kana_quiz",
      payload: { correct: true },
      occurred_at: T0 + 10_000,
    };
    const eventD: JaKanaEvent = {
      event_id: ulid(T0 + 16_000),
      device_id: "android-1",
      schema_version: SYNC_SCHEMA_VERSION,
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: "ja:triggers-upload-recovery",
      kind: "ja_kana_listen",
      payload: { source: "drill" },
      occurred_at: T0 + 16_000,
    };

    failOnce = true;
    const failedResC = await callWorker(
      syncRequest({ device_id: "mac-1", cursor: 2, events: [eventC] }),
      env,
      { now: () => T0 + 10_000 },
    );
    assert.equal(failedResC.status, 500);

    // Upload sync after grace window recovers `ja:recover-upload` AND persists `ja:triggers-upload-recovery`
    // strictly within 2 DB.batch calls (Regression R6)!
    fixture.batchCallCount = 0;
    const uploadRecovered = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 2, events: [eventD] }),
      env,
      { now: () => T0 + 16_000 },
    );
    assert.equal(uploadRecovered.status, 200);
    assert.equal(
      fixture.batchCallCount,
      2,
      "upload sync with stale recovery must stay strictly within 2 DB.batch calls",
    );
    assert.ok(fixture.maxParamsObserved <= D1_MAX_BOUND_PARAMS);
    const uploadRecoveredBody = (await uploadRecovered.json()) as SyncResponse;
    assert.deepEqual(uploadRecoveredBody.accepted_event_ids, [eventD.event_id]);
    assert.deepEqual(
      uploadRecoveredBody.snapshots.map((s) => [s.entity_id, s.last_seq]),
      [
        ["ja:recover-upload", 3],
        ["ja:triggers-upload-recovery", 4],
      ],
    );
    assert.equal(uploadRecoveredBody.cursor, 4);
  } finally {
    fixture.close();
  }
});

test("Regression R5: raw JSON -0 in cursor, occurred_at, and nested payload canonicalizes to 0 with zero dirty writes on rejection", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x88) });
    const id1 = ulid(T0);
    const id2 = ulid(T0 + 1_000);
    const id3 = ulid(T0 + 2_000);

    // 1. Empty DB: two brand-new events where raw JSON contains `-0` in cursor,
    // `occurred_at`, and nested payload. Must succeed (200), never misreport 409!
    const rawNegZeroBatch = `{"device_id":"mac-1","cursor":-0,"events":[` +
      `{"event_id":"${id1}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:neg0-a","kind":"ja_kana_quiz","payload":{"correct":true,"meta":{"n":-0,"arr":[-0]}},"occurred_at":-0},` +
      `{"event_id":"${id2}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:neg0-b","kind":"ja_kana_listen","payload":{"source":"chart"},"occurred_at":${T0 + 1_000}}` +
      `]}`;

    const res1 = await callWorker(
      syncRequest(null, { rawBody: rawNegZeroBatch }),
      env,
      { now: () => T0 },
    );
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as SyncResponse;
    assert.deepEqual(body1.accepted_event_ids, [id1, id2]);
    assert.equal(body1.snapshots.length, 2);
    assert.equal(body1.cursor, 2);

    // 2. Idempotent retry with +0 (and again with raw -0) both succeed cleanly.
    const retryPosZero = await callWorker(
      syncRequest(null, {
        rawBody: rawNegZeroBatch.replaceAll("-0", "0"),
      }),
      env,
      { now: () => T0 + 100 },
    );
    assert.equal(retryPosZero.status, 200);
    const retryNegZero = await callWorker(
      syncRequest(null, { rawBody: rawNegZeroBatch }),
      env,
      { now: () => T0 + 200 },
    );
    assert.equal(retryNegZero.status, 200);

    // 3. Conflicting mixed batch containing a new event + tampered id1 (-0) returns 409
    // and leaves ZERO dirty writes in review_events or entity_snapshots (even after recovery grace).
    const rawConflicting = `{"device_id":"mac-1","cursor":2,"events":[` +
      `{"event_id":"${id3}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:should-not-exist","kind":"ja_kana_listen","payload":{"source":"drill"},"occurred_at":-0},` +
      `{"event_id":"${id1}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:neg0-a","kind":"ja_kana_quiz","payload":{"correct":false,"meta":{"n":-0,"arr":[-0]}},"occurred_at":-0}` +
      `]}`;
    const conflictRes = await callWorker(
      syncRequest(null, { rawBody: rawConflicting }),
      env,
      { now: () => T0 + 300 },
    );
    assert.equal(conflictRes.status, 409);

    // Verify no residual event or snapshot exists before OR after recovery window.
    assert.equal(
      fixture.raw.prepare("SELECT event_id FROM review_events WHERE event_id = ?").get(id3),
      undefined,
    );
    assert.equal(
      fixture.raw
        .prepare("SELECT entity_id FROM entity_snapshots WHERE entity_id = ?")
        .get("ja:should-not-exist"),
      undefined,
    );

    const postGracePull = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 2, events: [] }),
      env,
      { now: () => T0 + 10_000 },
    );
    assert.equal(postGracePull.status, 200);
    const postGraceBody = (await postGracePull.json()) as SyncResponse;
    assert.deepEqual(postGraceBody.snapshots, []);
    assert.equal(postGraceBody.cursor, 2);
  } finally {
    fixture.close();
  }
});

test("Regression R7: raw JSON overflow numbers (1e400 / -1e400) are rejected with 400 INVALID_EVENT and leave zero DB residue", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0x99) });
    const idValid = ulid(T0);
    const idOverflowPos = ulid(T0 + 1_000);
    const idOverflowNeg = ulid(T0 + 2_000);
    const idOverflowTs = ulid(T0 + 3_000);

    // 1. Two-event batch on empty DB: valid event + nested `1e400` (Infinity) -> 400 INVALID_EVENT, 0 DB rows.
    const rawPosOverflow = `{"device_id":"mac-1","cursor":0,"events":[` +
      `{"event_id":"${idValid}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r7-clean","kind":"ja_kana_listen","payload":{"source":"chart"},"occurred_at":${T0}},` +
      `{"event_id":"${idOverflowPos}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r7-pos","kind":"ja_kana_quiz","payload":{"correct":true,"nested":{"big":1e400}},"occurred_at":${T0 + 1_000}}` +
      `]}`;
    const resPos = await callWorker(
      syncRequest(null, { rawBody: rawPosOverflow }),
      env,
      { now: () => T0 },
    );
    assert.equal(resPos.status, 400);
    const bodyPos = (await resPos.json()) as { error: { code: string } };
    assert.equal(bodyPos.error.code, "INVALID_EVENT");

    // 2. Nested `-1e400` (-Infinity) inside payload array -> 400 INVALID_EVENT.
    const rawNegOverflow = `{"device_id":"mac-1","cursor":0,"events":[` +
      `{"event_id":"${idOverflowNeg}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r7-neg","kind":"ja_kana_quiz","payload":{"correct":true,"arr":[-1e400]},"occurred_at":${T0 + 2_000}}` +
      `]}`;
    const resNeg = await callWorker(
      syncRequest(null, { rawBody: rawNegOverflow }),
      env,
      { now: () => T0 + 100 },
    );
    assert.equal(resNeg.status, 400);
    const bodyNeg = (await resNeg.json()) as { error: { code: string } };
    assert.equal(bodyNeg.error.code, "INVALID_EVENT");

    // 3. Overflow `occurred_at: 1e400` -> 400 INVALID_EVENT; overflow `cursor: 1e400` -> 400 INVALID_CURSOR.
    const rawTsOverflow = `{"device_id":"mac-1","cursor":0,"events":[` +
      `{"event_id":"${idOverflowTs}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r7-ts","kind":"ja_kana_listen","payload":{"source":"chart"},"occurred_at":1e400}` +
      `]}`;
    const resTs = await callWorker(
      syncRequest(null, { rawBody: rawTsOverflow }),
      env,
      { now: () => T0 + 200 },
    );
    assert.equal(resTs.status, 400);
    assert.equal(((await resTs.json()) as { error: { code: string } }).error.code, "INVALID_EVENT");

    const resCursor = await callWorker(
      syncRequest(null, { rawBody: `{"device_id":"mac-1","cursor":1e400,"events":[]}` }),
      env,
      { now: () => T0 + 300 },
    );
    assert.equal(resCursor.status, 400);
    assert.equal(((await resCursor.json()) as { error: { code: string } }).error.code, "INVALID_CURSOR");

    // 4. Lone UTF-16 surrogate in entity_id (not UTF-8 round-trippable in SQLite) -> 400 INVALID_EVENT, 0 DB rows.
    const rawLoneSurrogate = `{"device_id":"mac-1","cursor":0,"events":[` +
      `{"event_id":"${idOverflowTs}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:\\uD800","kind":"ja_kana_listen","payload":{"source":"chart"},"occurred_at":${T0 + 3_000}}` +
      `]}`;
    const resSurrogate = await callWorker(
      syncRequest(null, { rawBody: rawLoneSurrogate }),
      env,
      { now: () => T0 + 350 },
    );
    assert.equal(resSurrogate.status, 400);
    assert.equal(
      ((await resSurrogate.json()) as { error: { code: string } }).error.code,
      "INVALID_EVENT",
    );

    // Verify zero residual rows in review_events & entity_snapshots, even after recovery grace window.
    const eventCount = fixture.raw
      .prepare("SELECT COUNT(*) AS cnt FROM review_events")
      .get() as { cnt: number };
    const snapCount = fixture.raw
      .prepare("SELECT COUNT(*) AS cnt FROM entity_snapshots")
      .get() as { cnt: number };
    assert.equal(Number(eventCount.cnt), 0);
    assert.equal(Number(snapCount.cnt), 0);

    const postGracePull = await callWorker(
      syncRequest({ device_id: "android-1", cursor: 0, events: [] }),
      env,
      { now: () => T0 + 20_000 },
    );
    assert.equal(postGracePull.status, 200);
    const postGraceBody = (await postGracePull.json()) as SyncResponse;
    assert.deepEqual(postGraceBody.snapshots, []);
    assert.equal(postGraceBody.cursor, 0);
    assert.equal(postGraceBody.server_seq, 0);
  } finally {
    fixture.close();
  }
});

test("Regression R8: intra-batch duplicate event_id with 0 vs -0 in occurred_at and nested payload succeeds idempotently", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    const ulid = createMonotonicUlidFactory({ randomBytes: fixedBytes(0xaa) });
    const dupId = ulid(T0);
    const conflictId = ulid(T0 + 1_000);
    const protoId = ulid(T0 + 2_000);

    // 1. Same event_id twice in one batch: one with +0, one with -0 in occurred_at and nested payload.
    const rawIntraBatchDup = `{"device_id":"mac-1","cursor":0,"events":[` +
      `{"event_id":"${dupId}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r8-dup","kind":"ja_kana_quiz","payload":{"correct":true,"meta":{"n":0,"arr":[0]}},"occurred_at":0},` +
      `{"event_id":"${dupId}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r8-dup","kind":"ja_kana_quiz","payload":{"meta":{"arr":[-0],"n":-0},"correct":true},"occurred_at":-0}` +
      `]}`;
    const dupRes = await callWorker(
      syncRequest(null, { rawBody: rawIntraBatchDup }),
      env,
      { now: () => T0 },
    );
    assert.equal(dupRes.status, 200);
    const dupBody = (await dupRes.json()) as SyncResponse;
    assert.deepEqual(dupBody.accepted_event_ids, [dupId]);
    assert.equal(dupBody.snapshots.length, 1);
    assert.equal(dupBody.snapshots[0].entity_id, "ja:r8-dup");
    assert.equal(dupBody.cursor, 1);

    const storedDupCount = fixture.raw
      .prepare("SELECT COUNT(*) AS cnt FROM review_events WHERE event_id = ?")
      .get(dupId) as { cnt: number };
    assert.equal(Number(storedDupCount.cnt), 1);

    // 2. Real intra-batch conflict (same event_id with differing semantic payload) still returns 400 CONFLICTING_EVENT_ID.
    const rawRealConflict = `{"device_id":"mac-1","cursor":1,"events":[` +
      `{"event_id":"${conflictId}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r8-conflict","kind":"ja_kana_quiz","payload":{"correct":true},"occurred_at":-0},` +
      `{"event_id":"${conflictId}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r8-conflict","kind":"ja_kana_quiz","payload":{"correct":false},"occurred_at":0}` +
      `]}`;
    const conflictRes = await callWorker(
      syncRequest(null, { rawBody: rawRealConflict }),
      env,
      { now: () => T0 + 100 },
    );
    assert.equal(conflictRes.status, 400);
    assert.equal(
      ((await conflictRes.json()) as { error: { code: string } }).error.code,
      "CONFLICTING_EVENT_ID",
    );
    assert.equal(
      fixture.raw.prepare("SELECT event_id FROM review_events WHERE event_id = ?").get(conflictId),
      undefined,
    );

    // 3. Nested own `"__proto__"` key inside payload round-trips cleanly without prototype pollution or false 409.
    const rawNestedProto = `{"device_id":"mac-1","cursor":1,"events":[` +
      `{"event_id":"${protoId}","device_id":"mac-1","schema_version":1,"channel":"ja","entity_type":"ja_kana","entity_id":"ja:r8-proto","kind":"ja_kana_quiz","payload":{"correct":true,"nested":{"__proto__":{"safe":1}}},"occurred_at":${T0 + 2_000}}` +
      `]}`;
    const protoRes = await callWorker(
      syncRequest(null, { rawBody: rawNestedProto }),
      env,
      { now: () => T0 + 200 },
    );
    assert.equal(protoRes.status, 200);
    assert.equal(({} as Record<string, unknown>).safe, undefined);
  } finally {
    fixture.close();
  }
});

test("Regression R3: Bearer auth requires native crypto.subtle.timingSafeEqual (fail-closed 503 if missing/throwing) and supports dual-token rotation", async () => {
  const { fixture, env } = createFixtureAndEnv();
  try {
    // Primary token works and evaluates all configured slots (no short-circuit)
    timingSafeGuard.resetCallCount();
    const primaryRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: PRIMARY_TOKEN }),
      env,
    );
    assert.equal(primaryRes.status, 200);
    assert.equal(timingSafeGuard.callCount, 2);

    // Secondary rotation token works and evaluates all configured slots
    timingSafeGuard.resetCallCount();
    const secondaryRes = await worker.fetch(
      syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: SECONDARY_TOKEN }),
      env,
    );
    assert.equal(secondaryRes.status, 200);
    assert.equal(timingSafeGuard.callCount, 2);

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

    // Missing native crypto.subtle.timingSafeEqual -> fail-closed 503 (even with valid token!)
    const subtle = crypto.subtle as SubtleCrypto & {
      timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
    };
    const savedImpl = subtle.timingSafeEqual;
    try {
      delete subtle.timingSafeEqual;
      const missingNativeRes = await worker.fetch(
        syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: PRIMARY_TOKEN }),
        env,
      );
      assert.equal(missingNativeRes.status, 503);
      const missingNativeBody = (await missingNativeRes.json()) as {
        error: { code: string };
      };
      assert.equal(missingNativeBody.error.code, "TIMING_SAFE_EQUAL_UNAVAILABLE");

      // Throwing native crypto.subtle.timingSafeEqual -> fail-closed 503
      subtle.timingSafeEqual = () => {
        throw new Error("Simulated SubtleCrypto.timingSafeEqual failure");
      };
      const throwingNativeRes = await worker.fetch(
        syncRequest({ device_id: "mac-1", cursor: 0, events: [] }, { token: PRIMARY_TOKEN }),
        env,
      );
      assert.equal(throwingNativeRes.status, 503);
      const throwingNativeBody = (await throwingNativeRes.json()) as {
        error: { code: string };
      };
      assert.equal(throwingNativeBody.error.code, "TIMING_SAFE_EQUAL_UNAVAILABLE");
    } finally {
      subtle.timingSafeEqual = savedImpl;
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
