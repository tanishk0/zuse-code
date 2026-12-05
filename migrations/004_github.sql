-- Stores encrypted GitHub authorizations, hashed browser sessions, one-use OAuth state and repository provenance.
CREATE TABLE github_accounts (
  owner_id uuid PRIMARY KEY REFERENCES users(id),
  github_id bigint NOT NULL UNIQUE,
  login text NOT NULL,
  tokens text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE auth_sessions (
  token_hash text PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_owner ON auth_sessions(owner_id);
CREATE TABLE oauth_states (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  verifier text NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE sessions ADD COLUMN repository jsonb;
ALTER TABLE sessions ADD CONSTRAINT github_repository_shape CHECK(repository IS NULL OR (
  repository->>'kind'='github' AND repository ? 'fullName' AND repository ? 'repoId'
  AND repository ? 'baseBranch' AND repository->>'baseSha' ~ '^[0-9a-f]{40}$'
  AND NOT repository ? 'token' AND NOT repository ? 'apiKey'
));
