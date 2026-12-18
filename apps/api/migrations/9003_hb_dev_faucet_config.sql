-- hb-dev only: admin-configurable faucet switches, per-claim amounts and daily limits.
CREATE TABLE IF NOT EXISTS dev_faucet_config (
  kind TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  amount_minor INTEGER NOT NULL,
  per_day INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO dev_faucet_config (kind, enabled, amount_minor, per_day, updated_at) VALUES
  ('fish', 1, 5000, 3, 0),
  ('points', 1, 100000, 3, 0),
  ('credit', 1, 10000, 3, 0);
