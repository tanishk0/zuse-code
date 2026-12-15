-- Disposable Docker resources. A NULL checkpoint means the attempt never parked cleanly.
CREATE TABLE sandbox_cache (
  session_id uuid REFERENCES sessions(id) ON DELETE CASCADE,
  host text NOT NULL,
  token uuid NOT NULL,
  checkpoint_id uuid,
  idle_since timestamptz NOT NULL DEFAULT now(),
  stage text NOT NULL DEFAULT 'warm',
  PRIMARY KEY (session_id, host)
);
