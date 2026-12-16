// Creates owner-private immutable review artifacts, exports exact patches and reports recorded command evidence without inventing tests.
import { randomUUID } from "node:crypto";
import { reviewBytes } from "../../docker/sandbox/limits.js";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import { Budgets, lockQuota } from "../quotas/budgets.js";
import { quotaSettings } from "../quotas/config.js";
import { buildReview } from "./build.js";
import { canonical, digest } from "./digest.js";
import type { ReviewArtifact } from "./types.js";

export class ReviewService {
  constructor(readonly repository: Repository, readonly objects: ObjectStorage) {}
  async create(owner: string, session: string) {
    const store = await PostgresSessionStore.open(this.repository, this.objects, session, owner), id = randomUUID();
    let reserved = false;
    try {
      await transaction(store.client, async () => {
        await lockQuota(store.client);
        if ((await store.client.query("SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [session])).rowCount) throw new HttpError(409, "Wait for the active run before reviewing its saved changes.");
        const count = (await store.client.query("SELECT count(*) FROM review_builds WHERE owner_id=$1 AND created_at>now()-interval '1 hour'", [owner])).rows[0].count;
        if (Number(count) >= quotaSettings().reviewBuilds) throw new HttpError(429, "Review build allowance is exhausted for this rolling hour.");
        const busy = (await store.client.query(`SELECT (SELECT count(*) FROM runs WHERE status='running')+
          (SELECT count(*) FROM sessions WHERE status='initializing')+2*(SELECT count(*) FROM review_builds WHERE active AND expires_at>now()) AS total`)).rows[0].total;
        if (Number(busy) + 2 > quotaSettings().globalRuns) throw new HttpError(429, "Review needs two free sandbox slots; try again shortly.");
        await store.client.query("INSERT INTO review_builds(id,session_id,owner_id) VALUES($1,$2,$3)", [id, session, owner]);
      }); reserved = true;
      const row = await this.repository.session(session, owner), saved = await store.committed();
      const initial = (await store.client.query("SELECT * FROM checkpoints WHERE session_id=$1 ORDER BY created_at,id LIMIT 1", [session])).rows[0];
      const { archive } = await store.committed(initial.id);
      await transaction(store.client, async () => {
        await lockQuota(store.client);
        const slot = await store.client.query("UPDATE review_builds SET expires_at=now()+interval '6 minutes' WHERE id=$1 AND active AND expires_at>clock_timestamp() RETURNING id", [id]);
        if (!slot.rowCount) throw new HttpError(408, "Review reservation expired while loading checkpoints; request a new review.");
      });
      const result = await buildReview(archive, saved.archive, row.repository?.baseSha);
      const shells = new Map<number, string>();
      const commands = new Map<string, string>(), evidence: ReviewArtifact["verification"]["commands"] = [];
      let agentReport = "";
      let draft: ReviewArtifact["draft"];
      const messages = SessionManager.inMemory(store.directory, undefined, parseSessionEntries(saved.history)).buildSessionContext().messages;
      for (const message of messages as any[]) {
        if (message.role === "user") draft = undefined;
        if (message.role === "toolResult" && message.toolName === "preparePullRequest" && !message.isError) {
          const value = message.details?.draft;
          if (typeof value?.title === "string" && typeof value.body === "string") draft = value;
        }
        if (message.role === "assistant" && Array.isArray(message.content)) {
          const text = message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
          if (text) agentReport = text.slice(0, 4000);
        }
        if (message.role === "assistant" && Array.isArray(message.content)) for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const command = part.name === "bash" ? part.arguments?.command : part.name === "exec_command" ? part.arguments?.cmd
            : part.name === "write_stdin" ? shells.get(part.arguments?.session_id) : undefined;
          if (typeof command === "string") commands.set(part.id, command);
        }
        if (message.role === "toolResult" && commands.has(message.toolCallId)) {
          const command = commands.get(message.toolCallId)!;
          // A yield is not proof that a check finished.
          if (message.details?.session_id) { shells.set(message.details.session_id, command); continue; }
          evidence.push({ command: command.slice(0, 4000), toolError: message.isError === true || Boolean(message.details?.exit_code),
            output: (Array.isArray(message.content) ? message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") : "").slice(0, 2000) });
        }
      }
      const artifact: ReviewArtifact = { ...result, summary: `${result.files.length} changed files: ${result.files.filter((file) => file.status === "A").length} added, ${result.files.filter((file) => file.status === "D").length} deleted, ${result.files.filter((file) => file.status.startsWith("R")).length} renamed; ${result.files.filter((file) => file.binary).length} binary changes.`,
        ...(agentReport ? { agentReport } : {}), ...(draft ? { draft } : {}),
        verification: { source: `checkpoint:${saved.checkpoint.id}`, commands: evidence.slice(-20), note: "Recorded shell results from this saved context. Tests were not rerun for the review; inspect command output rather than assuming the task is correct." } };
      const text = JSON.stringify(artifact), key = `sessions/${session}/reviews/${id}.json`, hash = digest(text);
      if (Buffer.byteLength(text) > reviewBytes) throw new HttpError(413, "Review artifact exceeds 64 MiB.");
      const revision = digest(canonical({ checkpoint: saved.checkpoint.id, artifact: hash, tree: artifact.treeSha }));
      await new Budgets(this.repository.pool).storage(store.client, session, key, Buffer.byteLength(text)); await this.objects.putText(key, text);
      await store.client.query("INSERT INTO reviews(id,session_id,checkpoint_id,artifact_key,artifact_hash,revision,tree_sha,base_sha) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [id, session, saved.checkpoint.id, key, hash, revision, artifact.treeSha, artifact.baseSha]);
      return this.get(owner, id);
    } finally {
      if (reserved) await this.repository.pool.query("UPDATE review_builds SET active=false WHERE id=$1", [id]).catch(() => {});
      await store.close();
    }
  }
  async artifact(owner: string, id: string) {
    const row = (await this.repository.pool.query(`SELECT r.*,s.repository,s.owner_id FROM reviews r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND s.owner_id=$2 AND s.status!='deleted'`, [id, owner])).rows[0];
    if (!row) throw new HttpError(404, "Review not found.");
    const text = await this.objects.text(row.artifact_key); if (digest(text) !== row.artifact_hash) throw new Error("Review integrity check failed.");
    return { row, artifact: JSON.parse(text) as ReviewArtifact };
  }
  async get(owner: string, id: string) {
    const { row, artifact } = await this.artifact(owner, id);
    return { id: row.id, session_id: row.session_id, checkpoint_id: row.checkpoint_id, revision: row.revision,
      baseSha: artifact.baseSha, treeSha: artifact.treeSha, summary: artifact.summary, agentReport: artifact.agentReport, draft: artifact.draft, files: artifact.files, verification: artifact.verification, created_at: row.created_at };
  }
  async list(owner: string, session: string) {
    await this.repository.session(session, owner);
    return (await this.repository.pool.query("SELECT id,checkpoint_id,revision,tree_sha,base_sha,created_at FROM reviews WHERE session_id=$1 ORDER BY created_at DESC LIMIT 100", [session])).rows;
  }
  async patch(owner: string, id: string) { return (await this.artifact(owner, id)).artifact.patch; }
}
