CREATE TABLE IF NOT EXISTS download_leases (
  lease_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  ip TEXT NOT NULL,
  scope TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  accounted_bytes INTEGER NOT NULL DEFAULT 0,
  total_accounted_bytes INTEGER NOT NULL DEFAULT 0,
  content_length INTEGER,
  state TEXT NOT NULL DEFAULT 'active',
  lease_version INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  last_claim_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_leases_heartbeat ON download_leases(heartbeat_at);

CREATE INDEX IF NOT EXISTS idx_leases_state ON download_leases(state);
