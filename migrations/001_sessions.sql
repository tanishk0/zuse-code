-- Creates durable users, sessions, runs, checkpoint references and activity events with database-enforced invariants.
CREATE TABLE users (
  id uuid PRIMARY KEY,
  auth_subject text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  workspace_ref text NOT NULL,
  model_config jsonb NOT NULL CHECK (NOT (model_config ? 'apiKey')),
  status text NOT NULL DEFAULT 'initializing' CHECK (status IN ('initializing','ready','failed','deleted')),
  checkpoint_id uuid,
  recovery text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_owner_updated ON sessions(owner_id, updated_at DESC);
CREATE TABLE checkpoints (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  reason text NOT NULL,
  workspace_key text NOT NULL UNIQUE,
  history_key text NOT NULL UNIQUE,
  workspace_hash text NOT NULL CHECK (workspace_hash ~ '^[0-9a-f]{64}$'),
  history_hash text NOT NULL CHECK (history_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id, id)
);
ALTER TABLE sessions ADD CONSTRAINT session_checkpoint_owner
  FOREIGN KEY(id, checkpoint_id) REFERENCES checkpoints(session_id, id);
CREATE TABLE runs (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  instruction text NOT NULL CHECK (length(instruction) BETWEEN 1 AND 32000),
  status text NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','timed_out')),
  cancel_requested boolean NOT NULL DEFAULT false,
  history_key text,
  history_hash text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz
);
CREATE UNIQUE INDEX one_active_run_per_session ON runs(session_id) WHERE status IN ('queued','running');
CREATE INDEX runs_session_created ON runs(session_id, created_at DESC);
CREATE TABLE events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs(id),
  type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(run_id, sequence)
);
