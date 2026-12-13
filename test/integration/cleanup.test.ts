import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { testArchive, readNote } from "../support/archive.js";
import { test } from "node:test";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { cleanStorage } from "../../src/storage/cleanup.js";
import { ObjectStorage } from "../../src/storage/s3.js";

test("retention preserves Git dependencies and retries interrupted storage cleanup", { timeout: 120000 }, async () => {
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const schema = "cleanup_" + randomUUID().replaceAll("-", ""), admin = database(url.href);
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href), repository = new Repository(pool), owner = randomUUID();
  const bucket = "cleanup-" + randomUUID();
  const objects = new ObjectStorage({ endpoint: "http://127.0.0.1:9000", region: "us-east-1", bucket,
    accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true });
  const previous = process.env.ZUSE_RETAINED_CHECKPOINTS;
  process.env.ZUSE_RETAINED_CHECKPOINTS = "2";
  let id = "";
  try {
    await migrate(pool); await objects.initialize(); await repository.user(owner);
    id = (await repository.create(owner, "fixture", "Cleanup", { model: "test", baseUrl: "http://localhost", contextWindow: 100, maxTokens: 10, timeoutMs: 1000 })).id;
    const notices: string[] = [];
    const sweep = () => cleanStorage(repository, objects, message => notices.push(message));
    const store = await PostgresSessionStore.open(repository, objects, id, owner);
    const checkpoints: string[] = [];
    const orphan = `sessions/${id}/runs/abandoned.jsonl`;
    try {
      for (let i = 0; i < 13; i++) {
        const saved = await store.commit([{ head: String(i), entry: "history " + i + "\n" }], "version " + i, async file => testArchive(file, "workspace " + i));
        checkpoints.push(saved.id);
      }
      await pool.query(`INSERT INTO reviews(id,session_id,checkpoint_id,artifact_key,artifact_hash,revision,tree_sha,base_sha)
        VALUES(gen_random_uuid(),$1,$2,'review','hash','revision','tree','base')`, [id, checkpoints[2]]);
      await objects.putText(orphan, "abandoned");
      await objects.putText(orphan + ".untracked", "late upload");
      await pool.query(`INSERT INTO stored_objects(owner_id,session_id,object_key,bytes)
        VALUES($1,$2,$3,9),($1,$2,$3||'.absent',99)`, [owner,id,orphan]);
      await pool.query("UPDATE stored_objects SET created_at=now()-interval '2 hours'");
      await pool.query("UPDATE sessions SET updated_at=now()-interval '2 hours'");
      await sweep();
      assert.equal((await objects.text(orphan)), "abandoned", "a live session lock blocks cleanup");
    } finally { await store.close(); }
    const remove = objects.remove.bind(objects);
    objects.remove = async keys => { await remove(keys); throw new Error("lost delete response"); };
    await sweep();
    assert.equal(notices.length, 1);
    assert.equal((await pool.query("SELECT 1 FROM stored_objects WHERE object_key=$1", [orphan])).rowCount, 1);
    assert.equal(await objects.text(orphan + ".untracked"), "late upload");
    await pool.query("UPDATE stored_objects SET created_at=now()-interval '2 hours'");
    objects.remove = remove;
    await pool.query("UPDATE sessions SET storage_checked_at=NULL");
    await sweep();
    assert.equal(notices.length, 1);
    const kept = (await pool.query("SELECT id FROM checkpoints ORDER BY created_at")).rows.map(row => row.id);
    assert.deepEqual(kept, [0,1,2,10,11,12].map(i => checkpoints[i]));
    assert.equal((await objects.inventorySession(id)).length, kept.length);
    assert.equal((await pool.query("SELECT 1 FROM stored_objects")).rowCount, kept.length);
    const reopened = await PostgresSessionStore.open(repository, objects, id, owner);
    try {
      for (const i of [2,11,12]) {
        const saved = await reopened.committed(checkpoints[i]);
        assert.equal(readNote(saved.archive), "workspace " + i);
        assert.equal(saved.history, Array.from({ length: i + 1 }, (_, n) => `history ${n}\n`).join(""));
      }
      // Simulate pre-011 storage, then continue from each format.
      for (const format of ["database", "s3"]) {
        const old = await reopened.committed();
        const { id: version, historyHash } = old.checkpoint;
        const key = format === "s3" ? `sessions/${id}/old.jsonl` : null;
        if (key) await objects.putText(key, old.history);
        else await pool.query("INSERT INTO session_entries(session_id,head,entry) VALUES($1,$2,$3)", [id, historyHash, old.history]);
        await pool.query("UPDATE checkpoints SET history_head=NULL,history_key=$2 WHERE id=$1", [version, key]);
        assert.equal((await reopened.committed()).history, old.history);
        const head = randomUUID();
        await reopened.commit([{ head, entry: "continued\n" }], format, async () => assert.fail(), false);
        assert.equal((await reopened.committed()).history, old.history + "continued\n");
      }
      await pool.query("UPDATE session_entries SET entry='corrupt' WHERE session_id=$1 AND head='2'", [id]);
      await assert.rejects(reopened.committed(checkpoints[2]), /History integrity check failed/);
    } finally { await reopened.close(); }
  } finally {
    if (previous === undefined) delete process.env.ZUSE_RETAINED_CHECKPOINTS;
    else process.env.ZUSE_RETAINED_CHECKPOINTS = previous;
    if (id) await objects.removeSession(id);
    await objects.client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {});
    objects.close(); await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
