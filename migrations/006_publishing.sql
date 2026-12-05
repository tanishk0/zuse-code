-- Binds immutable reviews to checkpoints and records explicit publication approvals, retries and remote outcomes.
CREATE TABLE review_builds (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  active boolean NOT NULL DEFAULT true,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '6 minutes',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE reviews (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  checkpoint_id uuid NOT NULL REFERENCES checkpoints(id),
  artifact_key text NOT NULL UNIQUE,
  artifact_hash text NOT NULL,
  revision text NOT NULL,
  tree_sha text NOT NULL,
  base_sha text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id,id),
  FOREIGN KEY(session_id,checkpoint_id) REFERENCES checkpoints(session_id,id)
);
CREATE INDEX reviews_session_created ON reviews(session_id,created_at DESC);
CREATE TABLE publications (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id),
  review_id uuid NOT NULL REFERENCES reviews(id),
  plan jsonb NOT NULL,
  approval_hash text NOT NULL,
  approved_at timestamptz,
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK(status IN ('awaiting_approval','queued','running','succeeded','failed')),
  commit_sha text,
  destination_id bigint,
  pr_number integer,
  pr_url text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  retries integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_expires_at timestamptz,
  retry_after timestamptz,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  CHECK(status='awaiting_approval' OR approved_at IS NOT NULL),
  FOREIGN KEY(session_id,review_id) REFERENCES reviews(session_id,id)
);
CREATE UNIQUE INDEX one_active_publication_per_session ON publications(session_id) WHERE status IN ('queued','running');
CREATE TABLE publication_heads (
  session_id uuid PRIMARY KEY REFERENCES sessions(id),
  destination text NOT NULL,
  destination_id bigint NOT NULL,
  branch text NOT NULL,
  commit_sha text NOT NULL,
  pr_number integer,
  pr_url text
);
CREATE TABLE publication_events (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  publication_id uuid NOT NULL REFERENCES publications(id),
  type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
