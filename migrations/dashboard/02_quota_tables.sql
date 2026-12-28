CREATE TABLE IF NOT EXISTS budget_state (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  downloads_active INTEGER NOT NULL DEFAULT 0,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  bytes_reserved INTEGER NOT NULL DEFAULT 0,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  denied INTEGER NOT NULL DEFAULT 0,
  circuit_triggered INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT
);

CREATE TABLE IF NOT EXISTS d1_write_ledger (
  day TEXT PRIMARY KEY,
  rows_estimated INTEGER NOT NULL DEFAULT 0,
  last_claim_id TEXT
);

CREATE TABLE IF NOT EXISTS tx_guard (
  v INTEGER NOT NULL CHECK (v = 0)
);

CREATE TABLE IF NOT EXISTS ip_quota (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  last_claim_id TEXT
);

CREATE TABLE IF NOT EXISTS token_quota (
  jti TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  last_claim_id TEXT
);
