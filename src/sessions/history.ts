import { createHash, type Hash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ObjectStorage } from "../storage/s3.js";
import { HttpError } from "../db/repository.js";
import type { HistoryEntry } from "./store.js";
import { quotaSettings } from "../quotas/config.js";

export type HistoryCursor = { hash: Hash; head: string; root?: HistoryEntry };

export function extendHistory(cursor: HistoryCursor | undefined, entries: HistoryEntry[]) {
  const hash = cursor?.hash.copy() ?? createHash("sha256");
  let head = cursor?.head ?? null;
  const rows = entries.map(item => {
    const parent = head;
    head = item.head;
    hash.update(item.entry);
    return { ...item, parent };
  });
  if (cursor?.root) rows.unshift({ ...cursor.root, parent: null });
  if (!head) throw new Error("Missing session history.");
  return { next: { hash, head }, rows, digest: hash.copy().digest("hex") };
}

// Called under the session and quota locks, in the transaction publishing the head.
export async function appendHistory(client: PoolClient, session: string, rows: ReturnType<typeof extendHistory>["rows"]) {
  if (!rows.length) return;
  const result = await client.query(`INSERT INTO session_entries(session_id,head,parent,entry)
    SELECT $1,head,parent,entry FROM json_to_recordset($2) AS lines(head text,parent text,entry text)
    ON CONFLICT (session_id,head) DO UPDATE SET entry=excluded.entry
    WHERE session_entries.entry=excluded.entry AND session_entries.parent IS NOT DISTINCT FROM excluded.parent`, [session, JSON.stringify(rows)]);
  if (result.rowCount !== rows.length) throw new Error("Conflicting Pi history entry.");
  const usage = await client.query("SELECT sum(bytes) AS bytes FROM storage_usage WHERE owner_id=(SELECT owner_id FROM sessions WHERE id=$1)", [session]);
  if (Number(usage.rows[0].bytes) > quotaSettings().storageBytes) throw new HttpError(429, "Saved storage allowance exhausted; delete unused sessions.");
}

export async function readHistory(db: Pool | PoolClient, objects: ObjectStorage, session: string,
  row: { history_key: string | null; history_hash: string; history_head: string | null }) {
  const text: string = row.history_key ? await objects.text(row.history_key) :
    (await db.query(`WITH RECURSIVE path AS (
      SELECT parent,entry,0 AS depth FROM session_entries WHERE session_id=$1 AND head=$2
      UNION ALL SELECT e.parent,e.entry,p.depth+1 FROM path p JOIN session_entries e ON e.session_id=$1 AND e.head=p.parent
    ) SELECT string_agg(entry,'' ORDER BY depth DESC) AS history FROM path`, [session, row.history_head ?? row.history_hash])).rows[0].history;
  if (text == null) throw new Error("Missing session history.");
  const hash = createHash("sha256").update(text);
  if (hash.copy().digest("hex") !== row.history_hash) throw new Error("History integrity check failed.");
  const head = row.history_head ?? row.history_hash;
  // An old S3 transcript becomes the root of the first database append.
  return { text, cursor: { hash, head, root: row.history_key ? { head, entry: text } : undefined } };
}
