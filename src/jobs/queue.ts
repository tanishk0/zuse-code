// Publishes PostgreSQL outbox notifications to BullMQ and repairs missing Redis jobs without replaying claimed runs.
import { Queue } from "bullmq";
import type { Repository } from "../db/repository.js";
import { type JobSettings, redisOptions } from "./config.js";

export class RunQueue {
  readonly queue: Queue;
  private dispatching = false;
  constructor(readonly repository: Repository, readonly settings: JobSettings) {
    this.queue = new Queue("runs", { prefix: settings.prefix, connection: redisOptions(settings.redisUrl),
      defaultJobOptions: { attempts: 10000, backoff: { type: "fixed", delay: 1000 }, removeOnComplete: { age: 86400, count: 10000 }, removeOnFail: { age: 86400 } } });
    this.queue.on("error", () => { /* Outbox remains authoritative while Redis is unavailable. */ });
  }
  async publishOnce() {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      await this.repository.pool.query("INSERT INTO run_outbox(run_id) SELECT id FROM runs WHERE status='queued' ON CONFLICT DO NOTHING");
      const pending = await this.repository.pool.query(`SELECT o.run_id FROM run_outbox o JOIN runs r ON r.id=o.run_id
        WHERE r.status='queued' ORDER BY o.checked_at NULLS FIRST,o.created_at LIMIT 32`);
      for (const row of pending.rows) {
        try {
          const previous = await this.queue.getJob(row.run_id);
          if (previous && ["completed", "failed"].includes(await previous.getState())) await previous.remove();
          await this.queue.add("run", { runId: row.run_id }, { jobId: row.run_id });
          await this.repository.pool.query("UPDATE run_outbox SET published_at=COALESCE(published_at,now()),checked_at=now(),publish_attempts=publish_attempts+1,last_error=NULL WHERE run_id=$1", [row.run_id]);
        } catch {
          await this.repository.pool.query("UPDATE run_outbox SET checked_at=now(),publish_attempts=publish_attempts+1,last_error='Redis publication failed; retry pending' WHERE run_id=$1", [row.run_id]);
        }
      }
    } finally { this.dispatching = false; }
  }
  close() { return this.queue.close(); }
}
