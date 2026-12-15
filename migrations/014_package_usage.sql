CREATE TABLE package_usage (
  run_id uuid PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  requests integer NOT NULL CHECK (requests >= 0),
  bytes bigint NOT NULL CHECK (bytes >= 0)
);
