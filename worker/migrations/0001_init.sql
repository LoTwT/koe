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
