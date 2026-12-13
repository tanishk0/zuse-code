-- A head is the SHA-256 of the transcript through this entry. Multiple heads can
-- share a prefix, including runs started after a restore.
CREATE TABLE session_entries (
  session_id uuid NOT NULL REFERENCES sessions(id),
  head text NOT NULL,
  parent text,
  entry text NOT NULL,
  PRIMARY KEY(session_id, head),
  FOREIGN KEY(session_id, parent) REFERENCES session_entries(session_id, head)
);

-- Legacy S3 histories keep their keys. A null workspace key reuses the
-- physical checkpoint referenced by parent_id (also retained by pruning).
ALTER TABLE checkpoints
  ALTER COLUMN history_key DROP NOT NULL,
  ALTER COLUMN workspace_key DROP NOT NULL,
  ADD COLUMN git_commit text,
  ADD CHECK (workspace_key IS NOT NULL OR parent_id IS NOT NULL);

CREATE VIEW storage_usage AS
  SELECT owner_id, bytes FROM stored_objects
  UNION ALL
  SELECT s.owner_id, octet_length(e.entry) FROM session_entries e JOIN sessions s ON s.id=e.session_id;
