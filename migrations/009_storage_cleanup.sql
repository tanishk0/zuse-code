-- A deleted session stays pending until object removal and quota cleanup have both succeeded.
ALTER TABLE sessions ADD COLUMN cleanup_completed_at timestamptz, ADD COLUMN storage_checked_at timestamptz;
CREATE INDEX stored_objects_session ON stored_objects(session_id, created_at);
