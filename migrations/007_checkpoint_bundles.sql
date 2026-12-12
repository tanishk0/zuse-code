-- Legacy checkpoints are standalone tar files. A Git bundle may depend on an older bundle in the same session.
ALTER TABLE checkpoints
  ADD COLUMN parent_id uuid,
  ADD COLUMN bundle_hash text CHECK (bundle_hash ~ '^[0-9a-f]{64}$'),
  ADD FOREIGN KEY (session_id, parent_id) REFERENCES checkpoints(session_id, id);
ALTER TABLE sessions ADD COLUMN restored_at timestamptz;
