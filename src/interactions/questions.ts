// Publishes checkpoint-bound questions and atomically queues exactly one owner-authorized continuation for each answer.
import { randomUUID } from "node:crypto";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { lockQuota, tokenUsage } from "../quotas/budgets.js";
import { quotaSettings } from "../quotas/config.js";
import type { AgentConfig } from "../config.js";

export interface UserQuestion { id: string; question: string; options: string[] }
export async function prepareQuestion(repository: Repository, run: string, fence: string, call: string, question: string, options: string[]): Promise<UserQuestion> {
  const client = await repository.pool.connect();
  try { return await transaction(client, async () => {
    const owned = await client.query(`SELECT id FROM runs WHERE id=$1 AND lease_token=$2 AND status='running'
      AND NOT cancel_requested AND lease_expires_at>clock_timestamp() FOR UPDATE`, [run, fence]);
    if (!owned.rowCount) throw new Error("The run no longer owns permission to ask a question.");
    const result = (await client.query(`INSERT INTO user_questions(id,run_id,tool_call_id,question,options) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(run_id) DO UPDATE SET run_id=EXCLUDED.run_id RETURNING id,question,options`, [randomUUID(), run, call, question, JSON.stringify(options)])).rows[0];
    return result as UserQuestion;
  }); } finally { client.release(); }
}
export async function sessionQuestions(repository: Repository, owner: string, session: string) {
  await repository.session(session, owner);
  return (await repository.pool.query(`SELECT q.id,q.run_id,q.question,q.options,q.status,q.answer,q.continuation_run_id,q.created_at,q.answered_at
    FROM user_questions q JOIN runs r ON r.id=q.run_id WHERE r.session_id=$1 AND q.status!='preparing' ORDER BY q.created_at DESC LIMIT 100`, [session])).rows;
}
export async function answerQuestion(repository: Repository, owner: string, id: string, answer: string, model?: Omit<AgentConfig, "apiKey">) {
  const client = await repository.pool.connect();
  try { return await transaction(client, async () => {
    await lockQuota(client);
    const source = (await client.query(`SELECT r.session_id,r.id AS run_id FROM user_questions q JOIN runs r ON r.id=q.run_id JOIN sessions s ON s.id=r.session_id
      WHERE q.id=$1 AND s.owner_id=$2 AND s.status='ready'`, [id, owner])).rows[0];
    if (!source) throw new HttpError(404, "Question not found.");
    const session = (await client.query("SELECT checkpoint_id,model_config FROM sessions WHERE id=$1 AND owner_id=$2 AND status='ready' FOR UPDATE", [source.session_id, owner])).rows[0];
    if (!session) throw new HttpError(404, "Session not found.");
    const run = (await client.query("SELECT status FROM runs WHERE id=$1 FOR UPDATE", [source.run_id])).rows[0];
    const row = (await client.query("SELECT * FROM user_questions WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (row.status === "answered") {
      if (row.answer === answer) return row.continuation_run_id as string;
      throw new HttpError(409, "This question already has a different answer.");
    }
    if (row.status !== "pending" || run.status !== "waiting_for_user") throw new HttpError(409, "Question is not waiting for an answer.");
    if (row.checkpoint_id !== session.checkpoint_id) throw new HttpError(409, "Workspace changed since the question was saved; cancel this run and send a new instruction.");
    const limits = quotaSettings();
    const active = (await client.query(`SELECT count(*) FROM runs r JOIN sessions s ON s.id=r.session_id WHERE s.owner_id=$1 AND r.status IN ('queued','running')`, [owner])).rows[0].count;
    if (Number(active) >= limits.activeRuns) throw new HttpError(429, "Wait for or cancel your active run before answering this question.");
    const usage = await tokenUsage(client, owner), reserve = Number((model ?? session.model_config).contextWindow);
    if (usage.hourly + reserve > limits.hourlyTokens || usage.weekly + reserve > limits.weeklyTokens)
      throw new HttpError(429, "Token allowance is insufficient to continue; the question remains pending.");
    const continuation = randomUUID();
    await client.query("UPDATE runs SET status='continued' WHERE id=$1 AND status='waiting_for_user'", [row.run_id]);
    const instruction = `The user answered your saved question. Continue the original task from the committed workspace. Do not replay completed commands.\n${JSON.stringify({ questionId: id, question: row.question, answer })}`;
    if (instruction.length > 32000) throw new HttpError(400, "Answer contains too many escaped control characters.");
    await client.query("INSERT INTO runs(id,session_id,instruction,status,continuation_of) VALUES($1,$2,$3,'queued',$4)", [continuation, source.session_id, instruction, row.run_id]);
    await client.query("INSERT INTO run_outbox(run_id) VALUES($1)", [continuation]);
    await client.query("UPDATE user_questions SET status='answered',answer=$2,continuation_run_id=$3,answered_at=now() WHERE id=$1", [id, answer, continuation]);
    await client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'user.answered',$2)", [row.run_id, { type: "user.answered", questionId: id, answer, continuationRunId: continuation }]);
    return continuation;
  }); } finally { client.release(); }
}
