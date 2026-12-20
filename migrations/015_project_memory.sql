-- Notes live in quota-accounted, immutable Pi history. A null head shares nothing.
ALTER TABLE checkpoints ADD COLUMN notes_head text;
