ALTER TABLE runs ADD COLUMN request_id uuid, ADD UNIQUE (session_id, request_id);
