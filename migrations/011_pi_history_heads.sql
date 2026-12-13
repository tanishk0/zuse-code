-- Older database histories are still addressed by their checksum.
ALTER TABLE checkpoints ADD COLUMN history_head text;
ALTER TABLE runs ADD COLUMN history_head text;
