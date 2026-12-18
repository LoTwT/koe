/**
 * Three-phase `/sync` implementation backed by Cloudflare D1 and shared `src/core/` replay.
 *
 * Phase 1 (D1 `DB.batch` #1):
 *   - Independent `INSERT INTO review_events ... ON CONFLICT(event_id) DO NOTHING` per event
 *     (10 params each, well under D1's 100-param cap). SQLite `BEFORE INSERT` triggers
 *     (`trg_review_events_conflict_guard`, `trg_review_events_entity_type_guard`) enforce
 *     cross-batch content conflict and entity-type immutability atomically inside the
 *     transaction so any conflict rolls back the entire batch with zero compensating DELETE.
 *   - Query stored rows for all incoming `event_id`s to confirm idempotent acceptance.
 *   - Query full event history & `MAX(server_seq)` for affected `entity_id`s, global
 *     `MAX(server_seq)`, and (via CTE in the same batch) full history & `MAX(server_seq)`
 *     for up to 50 stale pending entities awaiting recovery after a prior failed Phase 3.
 *
 * Phase 2 (Worker JS pure deterministic replay):
 *   - Call `replayEventsByEntity()` from `src/core/replay.ts` (JA Leitner + EN `ts-fsrs@5.3.1`).
 *
 * Phase 3 (D1 `DB.batch` #2):
 *   - Watermark-guarded snapshot upsert (`WHERE excluded.last_seq > entity_snapshots.last_seq`).
 *   - Safe downlink incremental query restricted below the earliest uncovered actual event
 *     sequence (`min_pending_seq`), so in-flight cross-entity writes never advance `cursor`
 *     past unmaterialized events while legitimate AUTOINCREMENT gaps still advance freely.
 *   - Authoritative global `MAX(server_seq)` watermark query.
 *
 * Strictly executes <= 2 `DB.batch` calls on every path (including stale recovery):
 *   - Pull-only steady state: 1 `DB.batch`
 *   - Pull-only with stale recovery: 2 `DB.batch`
 *   - Upload sync (with or without stale recovery): 2 `DB.batch`
 */

import { replayEventsByEntity } from "../../src/core/replay.ts";
import {
  advanceSyncCursor,
  areReviewEventsEqual,
  MAX_SYNC_BATCH_SIZE,
  validateReviewEvent,
  validateSyncRequest,
  type EntitySnapshot,
  type ReviewEvent,
  type SyncRequest,
  type SyncResponse,
  type ValidationResult,
} from "../../src/core/sync-types.ts";
import type { D1Database, D1PreparedStatement } from "./env.ts";

export const DEFAULT_PENDING_RECOVERY_GRACE_MS = 5_000;
const MAX_RECOVERY_ENTITIES_PER_PASS = 50;
const MAX_JSON_NESTING_DEPTH = 64;

const ALLOWED_REVIEW_EVENT_KEYS = new Set<string>([
  "event_id",
  "device_id",
  "schema_version",
  "channel",
  "entity_type",
  "entity_id",
  "kind",
  "payload",
  "occurred_at",
]);

interface StoredReviewEventRow {
  readonly server_seq: number;
  readonly event_id: string;
  readonly device_id: string;
  readonly schema_version: number;
  readonly channel: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly kind: string;
  readonly payload_json: string;
  readonly occurred_at: number;
  readonly received_at: number;
}

interface EntityLastSeqRow {
  readonly entity_id: string;
  readonly last_seq: number;
}

interface MaxServerSeqRow {
  readonly max_server_seq: number | null;
}

interface StoredSnapshotRow {
  readonly entity_id: string;
  readonly channel: string;
  readonly entity_type: string;
  readonly snapshot_json: string;
  readonly last_seq: number;
  readonly updated_at: number;
}

export interface ExecuteSyncOptions {
  readonly nowMs?: number;
  readonly pendingRecoveryGraceMs?: number;
}

export type SyncExecutionResult =
  | { readonly ok: true; readonly response: SyncResponse }
  | {
      readonly ok: false;
      readonly status: 409;
      readonly code: "CONFLICTING_EVENT_ID" | "ENTITY_TYPE_MISMATCH";
      readonly message: string;
      readonly event_id?: string;
      readonly entity_id?: string;
    };

function normalizeNumber(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError("Non-finite numbers cannot be losslessly serialized in JSON");
  }
  return Object.is(value, -0) ? 0 : value;
}

function isWellFormedUnicodeString(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) {
        return false;
      }
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function defineOwnDataProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

type JsonSanitizeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

/**
 * Recursively validates and canonicalizes an untrusted JSON value before shared
 * validation or Phase 1 persistence:
 * - Rejects non-finite numbers (`Infinity`, `-Infinity`, `NaN`, e.g. raw JSON `1e400`)
 * - Normalizes `-0 -> 0` everywhere so `Object.is` matches SQLite/JSON round-trips
 * - Strips `undefined` object properties, sorts keys deterministically, and uses
 *   `Object.defineProperty` so own `"__proto__"` keys round-trip safely
 * - Rejects non-JSON values (`bigint`, `function`, `symbol`, array `undefined`) and
 *   excessive nesting depth
 */
function sanitizeJsonValue(
  value: unknown,
  path: string,
  depth: number = 0,
): JsonSanitizeResult {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    return {
      ok: false,
      message: `${path} exceeds max JSON nesting depth of ${MAX_JSON_NESTING_DEPTH}`,
    };
  }
  if (value === null || typeof value === "boolean") {
    return { ok: true, value };
  }
  if (typeof value === "string") {
    if (!isWellFormedUnicodeString(value)) {
      return {
        ok: false,
        message: `${path} contains an unpaired UTF-16 surrogate`,
      };
    }
    return { ok: true, value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        message: `${path} contains a non-finite number`,
      };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) {
        return {
          ok: false,
          message: `${path}[${i}] must not be undefined`,
        };
      }
      const itemRes = sanitizeJsonValue(value[i], `${path}[${i}]`, depth + 1);
      if (!itemRes.ok) {
        return itemRes;
      }
      out.push(itemRes.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (!isWellFormedUnicodeString(key)) {
        return {
          ok: false,
          message: `${path} contains a property key with an unpaired UTF-16 surrogate`,
        };
      }
      const prop = record[key];
      if (prop === undefined) {
        continue;
      }
      const propRes = sanitizeJsonValue(prop, `${path}.${key}`, depth + 1);
      if (!propRes.ok) {
        return propRes;
      }
      defineOwnDataProperty(out, key, propRes.value);
    }
    return { ok: true, value: out };
  }
  return {
    ok: false,
    message: `${path} contains unsupported JSON value type ${typeof value}`,
  };
}

function canonicalizeValue(value: unknown, depth: number = 0): unknown {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new RangeError(`Value exceeds max JSON nesting depth of ${MAX_JSON_NESTING_DEPTH}`);
  }
  if (typeof value === "number") {
    return normalizeNumber(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item === undefined) {
        throw new TypeError("Array elements must not be undefined in canonical JSON");
      }
      return canonicalizeValue(item, depth + 1);
    });
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (record[key] !== undefined) {
        defineOwnDataProperty(sorted, key, canonicalizeValue(record[key], depth + 1));
      }
    }
    return sorted;
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`);
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Reconstructs a validated event into its exact 9-field canonical shape with
 * `-0 -> 0` numeric normalization, finite-number enforcement, and canonicalized
 * payload so validation, storage, SQL trigger comparison, and `areReviewEventsEqual`
 * (which uses `Object.is`) always operate on identical structures.
 */
export function canonicalizeReviewEvent(event: ReviewEvent): ReviewEvent {
  return {
    event_id: event.event_id,
    device_id: event.device_id,
    schema_version: event.schema_version,
    channel: event.channel,
    entity_type: event.entity_type,
    entity_id: event.entity_id,
    kind: event.kind,
    payload: canonicalizeValue(event.payload),
    occurred_at: normalizeNumber(event.occurred_at),
  } as ReviewEvent;
}

/**
 * Performs pre-validation JSON sanitization (rejecting non-finite numbers such as
 * raw JSON `1e400`, normalizing `-0 -> 0` recursively, and rejecting unknown
 * top-level event fields) BEFORE calling `src/core`'s `validateSyncRequest`,
 * ensuring intra-batch duplicate detection, SQLite persistence, and post-Phase-1
 * `Object.is` comparison are 100% consistent.
 */
export function validateWorkerSyncRequest(
  input: unknown,
): ValidationResult<SyncRequest> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return validateSyncRequest(input);
  }
  const raw = input as Record<string, unknown>;

  if (
    typeof raw.device_id !== "string" ||
    raw.device_id.trim().length === 0
  ) {
    return validateSyncRequest(input);
  }
  if (!isWellFormedUnicodeString(raw.device_id)) {
    return {
      ok: false,
      code: "INVALID_DEVICE_ID",
      message: "SyncRequest.device_id contains an unpaired UTF-16 surrogate",
    };
  }

  const normalizedCursor =
    typeof raw.cursor === "number" && Object.is(raw.cursor, -0) ? 0 : raw.cursor;
  if (
    typeof normalizedCursor !== "number" ||
    !Number.isSafeInteger(normalizedCursor) ||
    normalizedCursor < 0
  ) {
    return validateSyncRequest({
      device_id: raw.device_id,
      cursor: normalizedCursor,
      events: raw.events,
    });
  }

  if (!Array.isArray(raw.events) || raw.events.length > MAX_SYNC_BATCH_SIZE) {
    return validateSyncRequest({
      device_id: raw.device_id,
      cursor: normalizedCursor,
      events: raw.events,
    });
  }

  const sanitizedEvents: unknown[] = [];
  for (let i = 0; i < raw.events.length; i += 1) {
    const rawEvent = raw.events[i];
    if (
      typeof rawEvent !== "object" ||
      rawEvent === null ||
      Array.isArray(rawEvent)
    ) {
      return {
        ok: false,
        code: "INVALID_EVENT",
        message: `events[${i}]: Event must be an object`,
      };
    }
    const eventRecord = rawEvent as Record<string, unknown>;
    for (const key of Object.keys(eventRecord)) {
      if (eventRecord[key] !== undefined && !ALLOWED_REVIEW_EVENT_KEYS.has(key)) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: `events[${i}]: unexpected property ${JSON.stringify(key)}`,
        };
      }
    }
    const sanitized = sanitizeJsonValue(eventRecord, `events[${i}]`);
    if (!sanitized.ok) {
      return {
        ok: false,
        code: "INVALID_EVENT",
        message: sanitized.message,
      };
    }
    sanitizedEvents.push(sanitized.value);
  }

  const validated = validateSyncRequest({
    device_id: raw.device_id,
    cursor: normalizedCursor,
    events: sanitizedEvents,
  });
  if (!validated.ok) {
    return validated;
  }

  return {
    ok: true,
    value: {
      device_id: validated.value.device_id,
      cursor: normalizeNumber(validated.value.cursor),
      events: validated.value.events.map(canonicalizeReviewEvent),
    },
  };
}

function buildPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function rowToReviewEvent(row: StoredReviewEventRow): ReviewEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new Error(`Corrupt payload_json in review_events for event_id "${row.event_id}"`);
  }
  const candidate = {
    event_id: row.event_id,
    device_id: row.device_id,
    schema_version: row.schema_version,
    channel: row.channel,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    kind: row.kind,
    payload,
    occurred_at: row.occurred_at,
  };
  const validated = validateReviewEvent(candidate);
  if (!validated.ok) {
    throw new Error(
      `Corrupt stored review_event "${row.event_id}": ${validated.message}`,
    );
  }
  return canonicalizeReviewEvent(validated.value);
}

function rowToEntitySnapshot(row: StoredSnapshotRow): EntitySnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.snapshot_json);
  } catch {
    throw new Error(
      `Corrupt snapshot_json in entity_snapshots for entity_id "${row.entity_id}"`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Invalid snapshot_json object for entity_id "${row.entity_id}"`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.state !== "object" ||
    record.state === null ||
    Array.isArray(record.state)
  ) {
    throw new Error(
      `Invalid snapshot_json.state object for entity_id "${row.entity_id}"`,
    );
  }
  if (row.channel === "ja" && row.entity_type === "ja_kana") {
    return {
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: row.entity_id,
      last_seq: Number(row.last_seq),
      updated_at: Number(row.updated_at),
      state: record.state as Extract<EntitySnapshot, { channel: "ja" }>["state"],
    };
  }
  if (row.channel === "en" && row.entity_type === "en_vocab") {
    return {
      channel: "en",
      entity_type: "en_vocab",
      entity_id: row.entity_id,
      last_seq: Number(row.last_seq),
      updated_at: Number(row.updated_at),
      state: record.state as Extract<EntitySnapshot, { channel: "en" }>["state"],
    };
  }
  throw new Error(
    `Unsupported snapshot channel/entity_type (${row.channel}/${row.entity_type}) for "${row.entity_id}"`,
  );
}

function extractMaxSeq(rows: readonly MaxServerSeqRow[]): number {
  const raw = rows[0]?.max_server_seq;
  if (raw === null || raw === undefined) {
    return 0;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function extractErrorText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = (current as Error & { cause?: unknown }).cause;
    } else if (typeof current === "string") {
      parts.push(current);
      break;
    } else {
      break;
    }
  }
  return parts.join(" | ");
}

function classifyPhase1TriggerError(
  err: unknown,
  uniqueEvents: readonly ReviewEvent[],
): Extract<SyncExecutionResult, { ok: false }> | null {
  const text = extractErrorText(err);
  if (text.includes("KOE_CONFLICTING_EVENT_ID")) {
    return {
      ok: false,
      status: 409,
      code: "CONFLICTING_EVENT_ID",
      message: "Submitted event_id already exists with differing content",
      ...(uniqueEvents.length === 1 ? { event_id: uniqueEvents[0].event_id } : {}),
    };
  }
  if (text.includes("KOE_ENTITY_TYPE_MISMATCH")) {
    return {
      ok: false,
      status: 409,
      code: "ENTITY_TYPE_MISMATCH",
      message: "Submitted event conflicts with existing entity channel/entity_type",
      ...(uniqueEvents.length === 1 ? { entity_id: uniqueEvents[0].entity_id } : {}),
    };
  }
  return null;
}

function buildDownlinkResponse(
  requestCursor: number,
  acceptedEventIds: readonly string[],
  downlinkRows: readonly StoredSnapshotRow[],
  globalMaxSeq: number,
): SyncResponse {
  const snapshots = downlinkRows.map(rowToEntitySnapshot);
  let nextCursor = requestCursor;
  for (const snapshot of snapshots) {
    nextCursor = advanceSyncCursor(nextCursor, snapshot.last_seq);
  }
  return {
    accepted_event_ids: acceptedEventIds,
    snapshots,
    cursor: nextCursor,
    server_seq: globalMaxSeq,
  };
}

const INSERT_EVENT_SQL = `
INSERT INTO review_events (
  event_id,
  device_id,
  schema_version,
  channel,
  entity_type,
  entity_id,
  kind,
  payload_json,
  occurred_at,
  received_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(event_id) DO NOTHING
`.trim();

const UPSERT_SNAPSHOT_SQL = `
INSERT INTO entity_snapshots (
  entity_id,
  channel,
  entity_type,
  snapshot_json,
  last_seq,
  updated_at
) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(entity_id) DO UPDATE SET
  channel = excluded.channel,
  entity_type = excluded.entity_type,
  snapshot_json = excluded.snapshot_json,
  last_seq = excluded.last_seq,
  updated_at = excluded.updated_at
WHERE excluded.last_seq > entity_snapshots.last_seq
`.trim();

/**
 * Safe downlink snapshot query: computes the earliest actual `review_events.server_seq`
 * not yet materialized in `entity_snapshots` (`min_pending_seq`) inside the same D1
 * transaction, and only emits snapshots strictly below `min_pending_seq`.
 *
 * - Legitimate AUTOINCREMENT gaps (no row in `review_events`) do NOT affect `min_pending_seq`.
 * - In-flight Phase 1 -> Phase 3 writes hold the safe cursor below their `server_seq` so
 *   cross-entity out-of-order completion can never cause another client to permanently skip them.
 */
const SELECT_SAFE_DOWNLINK_SNAPSHOTS_SQL = `
WITH pending AS (
  SELECT MIN(r.server_seq) AS min_pending_seq
  FROM review_events r
  LEFT JOIN entity_snapshots s ON s.entity_id = r.entity_id
  WHERE s.entity_id IS NULL OR r.server_seq > s.last_seq
)
SELECT
  s.entity_id,
  s.channel,
  s.entity_type,
  s.snapshot_json,
  s.last_seq,
  s.updated_at
FROM entity_snapshots s
CROSS JOIN pending p
WHERE s.last_seq > ?
  AND (p.min_pending_seq IS NULL OR s.last_seq < p.min_pending_seq)
ORDER BY s.last_seq ASC, s.entity_id ASC
`.trim();

const SELECT_GLOBAL_MAX_SEQ_SQL = `
SELECT COALESCE(MAX(server_seq), 0) AS max_server_seq
FROM review_events
`.trim();

const STALE_ENTITIES_CTE = `
WITH stale_entities AS (
  SELECT r.entity_id
  FROM review_events r
  LEFT JOIN entity_snapshots s ON s.entity_id = r.entity_id
  WHERE (s.entity_id IS NULL OR r.server_seq > s.last_seq)
    AND r.received_at <= ?
  GROUP BY r.entity_id
  ORDER BY MIN(r.server_seq) ASC, r.entity_id ASC
  LIMIT ${MAX_RECOVERY_ENTITIES_PER_PASS}
)
`.trim();

/**
 * CTE executed inside Batch #1 (1 bound param: `staleBefore`) to retrieve complete
 * event history for up to 50 stale pending entities without requiring an extra D1 batch.
 */
const SELECT_STALE_PENDING_HISTORY_SQL = `
${STALE_ENTITIES_CTE}
SELECT
  r.server_seq,
  r.event_id,
  r.device_id,
  r.schema_version,
  r.channel,
  r.entity_type,
  r.entity_id,
  r.kind,
  r.payload_json,
  r.occurred_at,
  r.received_at
FROM review_events r
INNER JOIN stale_entities se ON se.entity_id = r.entity_id
ORDER BY r.occurred_at ASC, r.event_id ASC
`.trim();

/**
 * Matching CTE executed inside Batch #1 (1 bound param: `staleBefore`) to retrieve
 * `MAX(server_seq)` for the exact same stale pending entities.
 */
const SELECT_STALE_PENDING_LAST_SEQ_SQL = `
${STALE_ENTITIES_CTE}
SELECT
  r.entity_id,
  MAX(r.server_seq) AS last_seq
FROM review_events r
INNER JOIN stale_entities se ON se.entity_id = r.entity_id
GROUP BY r.entity_id
`.trim();

async function runPhase3UpsertAndDownlink(
  db: D1Database,
  snapshotsToUpsert: readonly EntitySnapshot[],
  requestCursor: number,
  acceptedEventIds: readonly string[],
  minKnownServerSeq: number,
): Promise<SyncResponse> {
  const phase3Statements: D1PreparedStatement[] = [];
  for (const snapshot of snapshotsToUpsert) {
    phase3Statements.push(
      db
        .prepare(UPSERT_SNAPSHOT_SQL)
        .bind(
          snapshot.entity_id,
          snapshot.channel,
          snapshot.entity_type,
          JSON.stringify(snapshot),
          snapshot.last_seq,
          snapshot.updated_at,
        ),
    );
  }

  const downlinkIdx = phase3Statements.length;
  phase3Statements.push(
    db.prepare(SELECT_SAFE_DOWNLINK_SNAPSHOTS_SQL).bind(requestCursor),
  );

  const globalMaxSeqIdx = phase3Statements.length;
  phase3Statements.push(db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL));

  const phase3Results = await db.batch(phase3Statements);
  const downlinkRows = phase3Results[downlinkIdx]
    .results as unknown as StoredSnapshotRow[];
  const phase3GlobalMaxSeq = extractMaxSeq(
    phase3Results[globalMaxSeqIdx].results as unknown as MaxServerSeqRow[],
  );

  return buildDownlinkResponse(
    requestCursor,
    acceptedEventIds,
    downlinkRows,
    Math.max(minKnownServerSeq, phase3GlobalMaxSeq),
  );
}

export async function executeThreePhaseSync(
  db: D1Database,
  request: SyncRequest,
  options: ExecuteSyncOptions | number = {},
): Promise<SyncExecutionResult> {
  const resolvedOptions: ExecuteSyncOptions =
    typeof options === "number" ? { nowMs: options } : options;
  const nowMs = Math.trunc(resolvedOptions.nowMs ?? Date.now());
  const graceMs = Math.max(
    0,
    Math.trunc(
      resolvedOptions.pendingRecoveryGraceMs ?? DEFAULT_PENDING_RECOVERY_GRACE_MS,
    ),
  );
  const staleBefore = nowMs - graceMs;
  const normalizedCursor = normalizeNumber(request.cursor);

  // =========================================================================
  // Pull-only sync (`events.length === 0`):
  // - Steady state: 1 DB.batch
  // - Stale recovery: 2 DB.batch (Batch 1 CTE fetches stale history + last_seq;
  //   Batch 2 upserts recovered snapshots + safe downlink)
  // =========================================================================
  if (request.events.length === 0) {
    const pullResults = await db.batch([
      db.prepare(SELECT_SAFE_DOWNLINK_SNAPSHOTS_SQL).bind(normalizedCursor),
      db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL),
      db.prepare(SELECT_STALE_PENDING_HISTORY_SQL).bind(staleBefore),
      db.prepare(SELECT_STALE_PENDING_LAST_SEQ_SQL).bind(staleBefore),
    ]);
    const downlinkRows = pullResults[0].results as unknown as StoredSnapshotRow[];
    const globalMaxSeq = extractMaxSeq(
      pullResults[1].results as unknown as MaxServerSeqRow[],
    );
    const staleHistoryRows = pullResults[2].results as unknown as StoredReviewEventRow[];
    const staleLastSeqRows = pullResults[3].results as unknown as EntityLastSeqRow[];

    if (staleHistoryRows.length === 0) {
      return {
        ok: true,
        response: buildDownlinkResponse(
          normalizedCursor,
          [],
          downlinkRows,
          globalMaxSeq,
        ),
      };
    }

    const staleHistoryEvents = staleHistoryRows.map(rowToReviewEvent);
    const staleLastSeqByEntity = new Map<string, number>();
    for (const row of staleLastSeqRows) {
      staleLastSeqByEntity.set(row.entity_id, Number(row.last_seq));
    }
    const recoveredSnapshots = replayEventsByEntity(
      staleHistoryEvents,
      staleLastSeqByEntity,
    );

    const response = await runPhase3UpsertAndDownlink(
      db,
      recoveredSnapshots,
      normalizedCursor,
      [],
      globalMaxSeq,
    );
    return { ok: true, response };
  }

  // Canonicalize (`-0 -> 0`, sorted payload keys, exact 9 fields) & deduplicate
  // identical intra-batch duplicates before Phase 1.
  const uniqueEvents: ReviewEvent[] = [];
  const seenEventIds = new Set<string>();
  const entityIdSet = new Set<string>();
  for (const rawEvent of request.events) {
    const event = canonicalizeReviewEvent(rawEvent);
    if (!seenEventIds.has(event.event_id)) {
      seenEventIds.add(event.event_id);
      uniqueEvents.push(event);
    }
    entityIdSet.add(event.entity_id);
  }

  const eventIds = uniqueEvents.map((e) => e.event_id);
  const entityIds = Array.from(entityIdSet).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  // =========================================================================
  // Phase 1 (1st DB.batch): atomic INSERT ... ON CONFLICT DO NOTHING + triggers
  // + batch verification + batch history + CTE stale recovery history
  // =========================================================================
  const phase1Statements: D1PreparedStatement[] = [];
  for (const event of uniqueEvents) {
    phase1Statements.push(
      db
        .prepare(INSERT_EVENT_SQL)
        .bind(
          event.event_id,
          event.device_id,
          event.schema_version,
          event.channel,
          event.entity_type,
          event.entity_id,
          event.kind,
          canonicalJsonStringify(event.payload),
          event.occurred_at,
          nowMs,
        ),
    );
  }

  const eventIdPlaceholders = buildPlaceholders(eventIds.length);
  const entityIdPlaceholders = buildPlaceholders(entityIds.length);

  const storedBatchEventsIdx = phase1Statements.length;
  phase1Statements.push(
    db
      .prepare(
        `SELECT server_seq, event_id, device_id, schema_version, channel, entity_type, entity_id, kind, payload_json, occurred_at, received_at FROM review_events WHERE event_id IN (${eventIdPlaceholders})`,
      )
      .bind(...eventIds),
  );

  const entityHistoryIdx = phase1Statements.length;
  phase1Statements.push(
    db
      .prepare(
        `SELECT server_seq, event_id, device_id, schema_version, channel, entity_type, entity_id, kind, payload_json, occurred_at, received_at FROM review_events WHERE entity_id IN (${entityIdPlaceholders}) ORDER BY occurred_at ASC, event_id ASC`,
      )
      .bind(...entityIds),
  );

  const entityLastSeqIdx = phase1Statements.length;
  phase1Statements.push(
    db
      .prepare(
        `SELECT entity_id, MAX(server_seq) AS last_seq FROM review_events WHERE entity_id IN (${entityIdPlaceholders}) GROUP BY entity_id`,
      )
      .bind(...entityIds),
  );

  const globalMaxSeqIdx = phase1Statements.length;
  phase1Statements.push(db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL));

  const staleHistoryIdx = phase1Statements.length;
  phase1Statements.push(
    db.prepare(SELECT_STALE_PENDING_HISTORY_SQL).bind(staleBefore),
  );

  const staleLastSeqIdx = phase1Statements.length;
  phase1Statements.push(
    db.prepare(SELECT_STALE_PENDING_LAST_SEQ_SQL).bind(staleBefore),
  );

  let phase1Results;
  try {
    phase1Results = await db.batch(phase1Statements);
  } catch (err) {
    const classified = classifyPhase1TriggerError(err, uniqueEvents);
    if (classified !== null) {
      return classified;
    }
    throw err;
  }

  // Defense-in-depth verification on canonical events (SQLite trigger already enforced
  // atomically inside the Phase 1 transaction without partial writes).
  const storedBatchRows = phase1Results[storedBatchEventsIdx]
    .results as unknown as StoredReviewEventRow[];
  const storedByEventId = new Map<string, ReviewEvent>();
  for (const row of storedBatchRows) {
    storedByEventId.set(row.event_id, rowToReviewEvent(row));
  }

  for (const event of uniqueEvents) {
    const stored = storedByEventId.get(event.event_id);
    if (stored === undefined) {
      throw new Error(
        `Phase 1 invariant violation: event_id "${event.event_id}" missing after INSERT`,
      );
    }
    if (!areReviewEventsEqual(stored, event)) {
      return {
        ok: false,
        status: 409,
        code: "CONFLICTING_EVENT_ID",
        message: `event_id "${event.event_id}" already exists with differing content`,
        event_id: event.event_id,
      };
    }
  }

  const historyRows = phase1Results[entityHistoryIdx]
    .results as unknown as StoredReviewEventRow[];
  const historyEvents: ReviewEvent[] = historyRows.map(rowToReviewEvent);

  const entityLastSeqRows = phase1Results[entityLastSeqIdx]
    .results as unknown as EntityLastSeqRow[];
  const lastSeqByEntity = new Map<string, number>();
  for (const row of entityLastSeqRows) {
    lastSeqByEntity.set(row.entity_id, Number(row.last_seq));
  }

  // Merge any stale pending entities outside this batch directly from Batch #1 CTE results
  // so upload sync with recovery stays strictly at 2 DB.batch calls.
  const staleHistoryRows = phase1Results[staleHistoryIdx]
    .results as unknown as StoredReviewEventRow[];
  for (const row of staleHistoryRows) {
    if (!entityIdSet.has(row.entity_id)) {
      historyEvents.push(rowToReviewEvent(row));
    }
  }

  const staleLastSeqRows = phase1Results[staleLastSeqIdx]
    .results as unknown as EntityLastSeqRow[];
  for (const row of staleLastSeqRows) {
    if (!entityIdSet.has(row.entity_id)) {
      lastSeqByEntity.set(row.entity_id, Number(row.last_seq));
    }
  }

  const phase1GlobalMaxSeq = extractMaxSeq(
    phase1Results[globalMaxSeqIdx].results as unknown as MaxServerSeqRow[],
  );

  // =========================================================================
  // Phase 2 (Worker JS pure replay): Leitner (JA) + ts-fsrs@5.3.1 (EN)
  // =========================================================================
  const replayedSnapshots = replayEventsByEntity(historyEvents, lastSeqByEntity);

  // =========================================================================
  // Phase 3 (2nd DB.batch): Watermark-guarded snapshot upserts + safe downlink
  // =========================================================================
  const response = await runPhase3UpsertAndDownlink(
    db,
    replayedSnapshots,
    normalizedCursor,
    eventIds,
    phase1GlobalMaxSeq,
  );

  return { ok: true, response };
}
