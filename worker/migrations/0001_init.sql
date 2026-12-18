-- Idempotent initial D1 schema for koe sync backend.
-- Safe to re-run without dropping or mutating existing data.

CREATE TABLE IF NOT EXISTS review_events (
  server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  channel TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_events_entity_order
  ON review_events (entity_id, occurred_at ASC, event_id ASC);

CREATE INDEX IF NOT EXISTS idx_review_events_entity_seq
  ON review_events (entity_id, server_seq DESC);

CREATE TABLE IF NOT EXISTS entity_snapshots (
  entity_id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entity_snapshots_last_seq
  ON entity_snapshots (last_seq ASC, entity_id ASC);

-- Atomic Phase 1 guard: reject cross-batch event_id reuse with differing semantic content
-- inside the SQLite transaction (so DB.batch rolls back cleanly without compensating DELETE).
CREATE TRIGGER IF NOT EXISTS trg_review_events_conflict_guard
BEFORE INSERT ON review_events
WHEN EXISTS (
  SELECT 1
  FROM review_events existing
  WHERE existing.event_id = NEW.event_id
    AND (
      existing.device_id != NEW.device_id
      OR existing.schema_version != NEW.schema_version
      OR existing.channel != NEW.channel
      OR existing.entity_type != NEW.entity_type
      OR existing.entity_id != NEW.entity_id
      OR existing.kind != NEW.kind
      OR existing.payload_json != NEW.payload_json
      OR existing.occurred_at != NEW.occurred_at
    )
)
BEGIN
  SELECT RAISE(ABORT, 'KOE_CONFLICTING_EVENT_ID');
END;

-- Atomic Phase 1 guard: enforce immutable (channel, entity_type) per entity_id
-- for new event_ids (duplicate event_ids with altered channel/type are handled
-- deterministically by trg_review_events_conflict_guard above).
CREATE TRIGGER IF NOT EXISTS trg_review_events_entity_type_guard
BEFORE INSERT ON review_events
WHEN NOT EXISTS (
  SELECT 1
  FROM review_events dup
  WHERE dup.event_id = NEW.event_id
)
AND EXISTS (
  SELECT 1
  FROM review_events existing
  WHERE existing.entity_id = NEW.entity_id
    AND (
      existing.channel != NEW.channel
      OR existing.entity_type != NEW.entity_type
    )
)
BEGIN
  SELECT RAISE(ABORT, 'KOE_ENTITY_TYPE_MISMATCH');
END;
