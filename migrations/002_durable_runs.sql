-- Adds durable queue publication, worker leases and fencing tokens without changing historical run data.
ALTER TABLE runs ADD COLUMN lease_token uuid;
ALTER TABLE runs ADD COLUMN worker_id uuid;
ALTER TABLE runs ADD COLUMN execution_host text;
ALTER TABLE runs ADD COLUMN heartbeat_at timestamptz;
ALTER TABLE runs ADD COLUMN lease_expires_at timestamptz;
ALTER TABLE runs ADD COLUMN deadline_at timestamptz;
CREATE INDEX runs_expired_leases ON runs(lease_expires_at) WHERE status='running';
CREATE TABLE run_outbox (
  run_id uuid PRIMARY KEY REFERENCES runs(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  checked_at timestamptz,
  publish_attempts integer NOT NULL DEFAULT 0,
  last_error text
);
-- Recover queued Phase 4 records as notifications; execution claims remain conditional.
INSERT INTO run_outbox(run_id) SELECT id FROM runs WHERE status='queued' ON CONFLICT DO NOTHING;
