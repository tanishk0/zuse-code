-- Persists user questions and linked continuation runs, and meters trusted web requests across workers.
ALTER TABLE runs DROP CONSTRAINT runs_status_check;
ALTER TABLE runs ADD CONSTRAINT runs_status_check CHECK(status IN ('queued','running','completed','failed','cancelled','timed_out','waiting_for_user','continued'));
ALTER TABLE runs ADD COLUMN continuation_of uuid REFERENCES runs(id);
DROP INDEX one_active_run_per_session;
CREATE UNIQUE INDEX one_active_run_per_session ON runs(session_id) WHERE status IN ('queued','running','waiting_for_user');
CREATE TABLE user_questions (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL UNIQUE REFERENCES runs(id),
  tool_call_id text NOT NULL,
  question text NOT NULL CHECK(length(question) BETWEEN 1 AND 2000),
  options jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','pending','answered','cancelled')),
  checkpoint_id uuid REFERENCES checkpoints(id),
  answer text CHECK(length(answer) BETWEEN 1 AND 8000),
  continuation_run_id uuid UNIQUE REFERENCES runs(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz
);
CREATE TABLE web_requests (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  run_id uuid NOT NULL REFERENCES runs(id),
  kind text NOT NULL CHECK(kind IN ('search','fetch')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX web_requests_owner_time ON web_requests(owner_id,created_at);
