ALTER TABLE runs ADD COLUMN image_hash text, ADD COLUMN image_count integer NOT NULL DEFAULT 0;
ALTER TABLE run_outbox ADD COLUMN images jsonb;

-- Once claimed, Pi history holds the durable copy. Also clean up cancelled jobs.
CREATE FUNCTION release_run_images() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE run_outbox SET images=NULL WHERE run_id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER release_run_images AFTER UPDATE OF status ON runs
  FOR EACH ROW WHEN (NEW.image_count > 0 AND NEW.status NOT IN ('queued','running'))
  EXECUTE FUNCTION release_run_images();
