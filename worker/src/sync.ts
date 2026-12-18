/**
 * Three-phase `/sync` implementation backed by Cloudflare D1 and shared `src/core/` replay.
 *
 * Phase 1 (D1 `DB.batch` #1):
 *   - Independent `INSERT OR IGNORE INTO review_events` per event (10 params each, well under D1's 100-param cap)
 *   - Query stored rows for all incoming `event_id`s (conflict vs idempotent-retry verification)
 *   - Query full event history for affected `entity_id`s in `(occurred_at ASC, event_id ASC)` order
 *   - Query `MAX(server_seq)` per affected `entity_id` and global `MAX(server_seq)`
 *
 * Phase 2 (Worker JS pure deterministic replay):
 *   - Call `replayEventsByEntity()` from `src/core/replay.ts` (JA Leitner + EN `ts-fsrs@5.3.1`)
 *
 * Phase 3 (D1 `DB.batch` #2):
 *   - Watermark-guarded snapshot upsert (`WHERE excluded.last_seq > entity_snapshots.last_seq`)
 *   - Downlink incremental snapshots (`WHERE last_seq > ?cursor ORDER BY last_seq ASC, entity_id ASC`)
 *   - Authoritative global `MAX(server_seq)` watermark query
 */

import { replayEventsByEntity } from "../../src/core/replay.ts";
import {
  advanceSyncCursor,
  areReviewEventsEqual,
  validateReviewEvent,
  type EntitySnapshot,
  type ReviewEvent,
  type SyncRequest,
  type SyncResponse,
} from "../../src/core/sync-types.ts";
import type { D1Database, D1PreparedStatement } from "./env.ts";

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
  return validated.value;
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

async function cleanupUnacknowledgedEvents(
  db: D1Database,
  newlyInsertedIds: readonly string[],
): Promise<void> {
  if (newlyInsertedIds.length === 0) {
    return;
  }
  const placeholders = buildPlaceholders(newlyInsertedIds.length);
  await db
    .prepare(`DELETE FROM review_events WHERE event_id IN (${placeholders})`)
    .bind(...newlyInsertedIds)
    .run();
}

const INSERT_EVENT_SQL = `
INSERT OR IGNORE INTO review_events (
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

const SELECT_DOWNLINK_SNAPSHOTS_SQL = `
SELECT
  entity_id,
  channel,
  entity_type,
  snapshot_json,
  last_seq,
  updated_at
FROM entity_snapshots
WHERE last_seq > ?
ORDER BY last_seq ASC, entity_id ASC
`.trim();

const SELECT_GLOBAL_MAX_SEQ_SQL = `
SELECT COALESCE(MAX(server_seq), 0) AS max_server_seq
FROM review_events
`.trim();

export async function executeThreePhaseSync(
  db: D1Database,
  request: SyncRequest,
  nowMs: number = Date.now(),
): Promise<SyncExecutionResult> {
  // Pull-only sync: single read-only batch directly fetching incremental snapshots.
  if (request.events.length === 0) {
    const pullResults = await db.batch([
      db.prepare(SELECT_DOWNLINK_SNAPSHOTS_SQL).bind(request.cursor),
      db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL),
    ]);
    const snapshotRows = pullResults[0].results as unknown as StoredSnapshotRow[];
    const globalSeqRows = pullResults[1].results as unknown as MaxServerSeqRow[];
    const snapshots = snapshotRows.map(rowToEntitySnapshot);
    let nextCursor = request.cursor;
    for (const snapshot of snapshots) {
      nextCursor = advanceSyncCursor(nextCursor, snapshot.last_seq);
    }
    const serverSeq = extractMaxSeq(globalSeqRows);
    return {
      ok: true,
      response: {
        accepted_event_ids: [],
        snapshots,
        cursor: nextCursor,
        server_seq: serverSeq,
      },
    };
  }

  // Deduplicate identical intra-batch duplicates (conflicts already rejected by validateSyncRequest).
  const uniqueEvents: ReviewEvent[] = [];
  const seenEventIds = new Set<string>();
  const entityIdSet = new Set<string>();
  for (const event of request.events) {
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
  const receivedAt = Math.trunc(nowMs);

  // =========================================================================
  // Phase 1 (1st DB.batch): INSERT OR IGNORE per event + verification queries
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
          receivedAt,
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

  const phase1Results = await db.batch(phase1Statements);

  const newlyInsertedIds: string[] = [];
  for (let i = 0; i < uniqueEvents.length; i += 1) {
    const changes = phase1Results[i].meta?.changes ?? 0;
    if (changes > 0) {
      newlyInsertedIds.push(uniqueEvents[i].event_id);
    }
  }

  const storedBatchRows = phase1Results[storedBatchEventsIdx]
    .results as unknown as StoredReviewEventRow[];
  const storedByEventId = new Map<string, ReviewEvent>();
  for (const row of storedBatchRows) {
    storedByEventId.set(row.event_id, rowToReviewEvent(row));
  }

  // Verify every submitted event_id matches the stored event semantically.
  for (const event of uniqueEvents) {
    const stored = storedByEventId.get(event.event_id);
    if (stored === undefined) {
      await cleanupUnacknowledgedEvents(db, newlyInsertedIds);
      throw new Error(
        `Phase 1 invariant violation: event_id "${event.event_id}" missing after INSERT OR IGNORE`,
      );
    }
    if (!areReviewEventsEqual(stored, event)) {
      await cleanupUnacknowledgedEvents(db, newlyInsertedIds);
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
  const historyEvents: ReviewEvent[] = [];
  const entityKindTracker = new Map<string, { channel: string; entity_type: string }>();

  for (const row of historyRows) {
    const parsed = rowToReviewEvent(row);
    const seenKind = entityKindTracker.get(parsed.entity_id);
    if (seenKind === undefined) {
      entityKindTracker.set(parsed.entity_id, {
        channel: parsed.channel,
        entity_type: parsed.entity_type,
      });
    } else if (
      seenKind.channel !== parsed.channel ||
      seenKind.entity_type !== parsed.entity_type
    ) {
      await cleanupUnacknowledgedEvents(db, newlyInsertedIds);
      return {
        ok: false,
        status: 409,
        code: "ENTITY_TYPE_MISMATCH",
        message: `entity_id "${parsed.entity_id}" has conflicting channel/entity_type history`,
        entity_id: parsed.entity_id,
      };
    }
    historyEvents.push(parsed);
  }

  const entityLastSeqRows = phase1Results[entityLastSeqIdx]
    .results as unknown as EntityLastSeqRow[];
  const lastSeqByEntity = new Map<string, number>();
  for (const row of entityLastSeqRows) {
    lastSeqByEntity.set(row.entity_id, Number(row.last_seq));
  }

  const phase1GlobalMaxSeq = extractMaxSeq(
    phase1Results[globalMaxSeqIdx].results as unknown as MaxServerSeqRow[],
  );

  // =========================================================================
  // Phase 2 (Worker JS pure replay): Leitner (JA) + ts-fsrs@5.3.1 (EN)
  // =========================================================================
  const replayedSnapshots = replayEventsByEntity(historyEvents, lastSeqByEntity);

  // =========================================================================
  // Phase 3 (2nd DB.batch): Watermark-guarded snapshot upserts + downlink
  // =========================================================================
  const phase3Statements: D1PreparedStatement[] = [];
  for (const snapshot of replayedSnapshots) {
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
    db.prepare(SELECT_DOWNLINK_SNAPSHOTS_SQL).bind(request.cursor),
  );

  const phase3GlobalMaxSeqIdx = phase3Statements.length;
  phase3Statements.push(db.prepare(SELECT_GLOBAL_MAX_SEQ_SQL));

  const phase3Results = await db.batch(phase3Statements);
  const downlinkRows = phase3Results[downlinkIdx]
    .results as unknown as StoredSnapshotRow[];
  const downlinkSnapshots = downlinkRows.map(rowToEntitySnapshot);

  let nextCursor = request.cursor;
  for (const snapshot of downlinkSnapshots) {
    nextCursor = advanceSyncCursor(nextCursor, snapshot.last_seq);
  }

  const phase3GlobalMaxSeq = extractMaxSeq(
    phase3Results[phase3GlobalMaxSeqIdx].results as unknown as MaxServerSeqRow[],
  );
  const serverSeq = Math.max(phase1GlobalMaxSeq, phase3GlobalMaxSeq);

  return {
    ok: true,
    response: {
      accepted_event_ids: eventIds,
      snapshots: downlinkSnapshots,
      cursor: nextCursor,
      server_seq: serverSeq,
    },
  };
}
