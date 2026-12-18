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
 *   - Query full event history for affected `entity_id`s in `(occurred_at ASC, event_id ASC)`
 *     order, per-entity `MAX(server_seq)`, global `MAX(server_seq)`, and any stale pending
 *     entities awaiting recovery after an earlier failed Phase 3.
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
 */

import { replayEventsByEntity } from "../../src/core/replay.ts";
import {
  advanceSyncCursor,
  areReviewEventsEqual,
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

interface PendingEntityRow {
  readonly entity_id: string;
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

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Reconstructs a validated event into its exact 9-field canonical shape with
 * canonicalized payload so validation, storage, SQL trigger comparison, and
 * `areReviewEventsEqual` always operate on identical structures.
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
    occurred_at: event.occurred_at,
  } as ReviewEvent;
}

/**
 * Validates an incoming sync request with `src/core`'s `validateSyncRequest` and
 * strictly rejects unknown top-level event fields with `400 INVALID_EVENT`, then
 * returns canonicalized events.
 */
export function validateWorkerSyncRequest(
  input: unknown,
): ValidationResult<SyncRequest> {
  const base = validateSyncRequest(input);
  if (!base.ok) {
    return base;
  }

  const canonicalEvents: ReviewEvent[] = [];
  for (let i = 0; i < base.value.events.length; i += 1) {
    const event = base.value.events[i];
    const record = event as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (record[key] !== undefined && !ALLOWED_REVIEW_EVENT_KEYS.has(key)) {
        return {
          ok: false,
          code: "INVALID_EVENT",
          message: `events[${i}]: unexpected property ${JSON.stringify(key)}`,
        };
      }
    }
    canonicalEvents.push(canonicalizeReviewEvent(event));
  }

  return {
    ok: true,
    value: {
      device_id: base.value.device_id,
      cursor: base.value.cursor,
      events: canonicalEvents,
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

const SELECT_STALE_PENDING_ENTITIES_SQL = `
SELECT r.entity_id
FROM review_events r
LEFT JOIN entity_snapshots s ON s.entity_id = r.entity_id
WHERE (s.entity_id IS NULL OR r.server_seq > s.last_seq)
  AND r.received_at <= ?
GROUP BY r.entity_id
ORDER BY MIN(r.server_seq) ASC
LIMIT ${MAX_RECOVERY_ENTITIES_PER_PASS}
`.trim();

async function fetchEntitiesForReplay(
  db: D1Database,
  entityIds: readonly string[],
): Promise<{
  readonly historyEvents: ReviewEvent[];
  readonly lastSeqByEntity: Map<string, number>;
}> {
  if (entityIds.length === 0) {
    return { historyEvents: [], lastSeqByEntity: new Map() };
  }
  const placeholders = buildPlaceholders(entityIds.length);
  const results = await db.batch([
    db
      .prepare(
        `SELECT server_seq, event_id, device_id, schema_version, channel, entity_type, entity_id, kind, payload_json, occurred_at, received_at FROM review_events WHERE entity_id IN (${placeholders}) ORDER BY occurred_at ASC, event_id ASC`,
      )
      .bind(...entityIds),
    db
      .prepare(
        `SELECT entity_id, MAX(server_seq) AS last_seq FROM review_events WHERE entity_id IN (${placeholders}) GROUP BY entity_id`,
      )
      .bind(...entityIds),
  ]);

  const historyRows = results[0].results as unknown as StoredReviewEventRow[];
  const lastSeqRows = results[1].results as unknown as EntityLastSeqRow[];

  const historyEvents = historyRows.map(rowToReviewEvent);
  const lastSeqByEntity = new Map<string, number>();
  for (const row of lastSeqRows) {
    lastSeqByEntity.set(row.entity_id, Number(row.last_seq));
  }
  return { historyEvents, lastSeqByEntity };
}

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

  // =========================================================================
  // Pull-only sync (`events.length === 0`):
  // Single read-only batch in steady state; triggers bounded recovery only
  // when stale unmaterialized entities exist (e.g. after a prior Phase 3 failure).
  // =========================================================================
  if (request.events.length === 0) {
    const pullResults = await db.batch([
      db.prepare(SELECT_SAFE_DOWNLINK_SNAPSHOTS_SQL).bind(request.cursor),
      db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL),
      db.prepare(SELECT_STALE_PENDING_ENTITIES_SQL).bind(staleBefore),
    ]);
    const downlinkRows = pullResults[0].results as unknown as StoredSnapshotRow[];
    const globalMaxSeq = extractMaxSeq(
      pullResults[1].results as unknown as MaxServerSeqRow[],
    );
    const staleEntityRows = pullResults[2].results as unknown as PendingEntityRow[];

    if (staleEntityRows.length === 0) {
      return {
        ok: true,
        response: buildDownlinkResponse(
          request.cursor,
          [],
          downlinkRows,
          globalMaxSeq,
        ),
      };
    }

    const staleEntityIds = staleEntityRows.map((row) => row.entity_id);
    const recovered = await fetchEntitiesForReplay(db, staleEntityIds);
    const recoveredSnapshots =
      recovered.historyEvents.length > 0
        ? replayEventsByEntity(recovered.historyEvents, recovered.lastSeqByEntity)
        : [];

    const response = await runPhase3UpsertAndDownlink(
      db,
      recoveredSnapshots,
      request.cursor,
      [],
      globalMaxSeq,
    );
    return { ok: true, response };
  }

  // Canonicalize & deduplicate identical intra-batch duplicates (conflicts already
  // rejected by validateSyncRequest).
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

  const stalePendingIdx = phase1Statements.length;
  phase1Statements.push(
    db.prepare(SELECT_STALE_PENDING_ENTITIES_SQL).bind(staleBefore),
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

  const phase1GlobalMaxSeq = extractMaxSeq(
    phase1Results[globalMaxSeqIdx].results as unknown as MaxServerSeqRow[],
  );

  // If stale unmaterialized entities exist outside this batch (e.g. prior Phase 3 failure),
  // fetch and merge them into Phase 2 + Phase 3 recovery.
  const staleEntityRows = phase1Results[stalePendingIdx]
    .results as unknown as PendingEntityRow[];
  const extraRecoveryEntityIds = staleEntityRows
    .map((row) => row.entity_id)
    .filter((id) => !entityIdSet.has(id));

  if (extraRecoveryEntityIds.length > 0) {
    const recovered = await fetchEntitiesForReplay(db, extraRecoveryEntityIds);
    for (const ev of recovered.historyEvents) {
      historyEvents.push(ev);
    }
    for (const [eid, seq] of recovered.lastSeqByEntity) {
      lastSeqByEntity.set(eid, seq);
    }
  }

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
    request.cursor,
    eventIds,
    phase1GlobalMaxSeq,
  );

  return { ok: true, response };
}
