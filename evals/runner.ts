import { mkdtempSync, readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runAgent, type Mode } from './agent.ts';
import { freshWorkspace, applyPatch, grade } from './grader.ts';
import { summarize } from './metrics.ts';
import type { EvalResult, Task } from './types.ts';

const root = dirname(fileURLToPath(import.meta.url));
const mode = (process.argv.find(a => a.startsWith('--mode='))?.split('=')[1] ?? 'demo-good') as Mode;
const localDemo = process.argv.includes('--local-demo');
if (!['demo-good', 'demo-bad', 'demo-regression', 'zuse'].includes(mode)) throw new Error('Unknown mode');
if (localDemo && mode === 'zuse') throw new Error('Local execution is only for trusted demos.');

async function runTask(taskDir: string): Promise<EvalResult> {
  const task: Task = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8'));
  const started = Date.now();
  const temp = mkdtempSync(join(tmpdir(), 'zuse-eval-'));
  const result: EvalResult = { taskId: task.id, status: 'error', durationMs: 0 };
  try {
    const fixture = join(taskDir, 'fixture');
    const tests = join(taskDir, 'tests');
    const agentWorkspace = join(temp, 'agent');
    const gradingWorkspace = join(temp, 'grading');
    freshWorkspace(fixture, agentWorkspace);
    freshWorkspace(fixture, gradingWorkspace);
    result.baseline = grade(gradingWorkspace, tests, localDemo);
    if (result.baseline.target.passed || !result.baseline.regression.passed) {
      throw new Error('Invalid baseline: target should fail and regression should pass.');
    }
    const agentStarted = Date.now();
    const agent = await runAgent(task, agentWorkspace, mode);
    result.agentDurationMs = Date.now() - agentStarted;
    result.patch = agent.patch;
    result.inputTokens = agent.inputTokens;
    result.outputTokens = agent.outputTokens;
    result.costUsd = agent.costUsd;
    applyPatch(gradingWorkspace, agent.patch);
    result.grading = grade(gradingWorkspace, tests, localDemo);
    result.status = result.grading.target.passed && result.grading.regression.passed ? 'passed' : 'failed';
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    result.durationMs = Date.now() - started;
    rmSync(temp, { recursive: true, force: true });
  }
  return result;
}

const results: EvalResult[] = [];
for (const entry of readdirSync(join(root, 'tasks'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const result = await runTask(join(root, 'tasks', entry.name));
  results.push(result);
  console.log(`${result.taskId}: ${result.status}${result.error ? ` (${result.error})` : ''}`);
}
const report = { runId: randomUUID(), timestamp: new Date().toISOString(), mode, localDemo, summary: summarize(results), results };
mkdirSync(join(root, 'results'), { recursive: true });
const path = join(root, 'results', `${report.runId}.json`);
writeFileSync(path, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.summary, null, 2));
console.log(`Report: ${path}`);
process.exitCode = results.length && results.every(r => r.status === 'passed') ? 0 : 1;
