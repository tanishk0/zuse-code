import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task, AgentResult } from './types.ts';

export type Mode = 'demo-good' | 'demo-bad' | 'demo-regression' | 'zuse';

export async function runAgent(task: Task, workspace: string, mode: Mode): Promise<AgentResult> {
  if (mode === 'zuse') {
    // A trusted adapter executable invokes Zuse and returns JSON, not logs.
    const command = process.env.ZUSE_ADAPTER;
    if (!command) throw new Error('Set ZUSE_ADAPTER to your trusted adapter executable.');
    const args = JSON.parse(process.env.ZUSE_ADAPTER_ARGS ?? '[]');
    const result = spawnSync(command, args, {
      input: JSON.stringify({ instruction: task.instruction, workspace, timeoutMs: task.agentTimeoutMs }),
      encoding: 'utf8', timeout: task.agentTimeoutMs, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error(result.error?.message ?? result.stderr ?? 'Agent failed');
    const response: AgentResult = JSON.parse(result.stdout);
    if (typeof response.patch !== 'string') throw new Error('Adapter must return a patch string.');
    return response;
  }

  // Simulated agent: validates the evaluation infrastructure without an LLM.
  const file = join(workspace, 'calculator.mjs');
  let code = readFileSync(file, 'utf8');
  if (mode !== 'demo-bad') code = code.replace('a * b', 'a / b');
  if (mode === 'demo-regression') code = code.replace('a + b', 'a - b');
  writeFileSync(file, code);
  execFileSync('git', ['add', '-A'], { cwd: workspace });
  const patch = execFileSync('git', ['diff', '--cached', '--binary', 'HEAD'], { cwd: workspace, encoding: 'utf8' });
  return { patch };
}
