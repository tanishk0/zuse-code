-- Persists conservative provider reservations, compute admission charges and immutable-object storage accounting.
CREATE TABLE model_requests (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  run_id uuid NOT NULL REFERENCES runs(id),
  model text NOT NULL,
  reserved_tokens integer NOT NULL CHECK(reserved_tokens > 0),
  charged_tokens integer NOT NULL CHECK(charged_tokens >= 0),
  accounting text NOT NULL DEFAULT 'reserved' CHECK(accounting IN ('reserved','reported','conservative')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  expires_at timestamptz NOT NULL
);
CREATE INDEX model_requests_owner_time ON model_requests(owner_id,created_at);
CREATE INDEX model_requests_active ON model_requests(expires_at) WHERE finished_at IS NULL;
ALTER TABLE runs ADD COLUMN compute_ms integer NOT NULL DEFAULT 0 CHECK(compute_ms >= 0);
CREATE TABLE stored_objects (
  object_key text PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  session_id uuid NOT NULL REFERENCES sessions(id),
  bytes bigint NOT NULL CHECK(bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stored_objects_owner ON stored_objects(owner_id);
-- Existing immutable objects have no reliable sizes in metadata. They must be inventoried before a public deployment.
