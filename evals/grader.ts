import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TestResult } from './types.ts';

export function freshWorkspace(fixture: string, destination: string) {
  mkdirSync(destination, { recursive: true });
  cpSync(fixture, destination, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: destination });
  execFileSync('git', ['add', '-A'], { cwd: destination });
  execFileSync('git', ['-c', 'user.name=Eval', '-c', 'user.email=eval@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline'], { cwd: destination });
}

export function applyPatch(workspace: string, patch: string) {
  if (!patch.trim()) return;
  for (const flags of [['--check'], []]) {
    execFileSync('git', ['apply', ...flags, '-'], { cwd: workspace, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

export function runTest(workspace: string, testsDir: string, file: string, localDemo: boolean): TestResult {
  const started = Date.now();
  const name = `zuse-eval-${randomUUID()}`;
  const image = process.env.EVAL_NODE_IMAGE ?? 'node:22-bookworm-slim';
  const args = ['run', '--rm', '--name', name, '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '128',
    '--memory', '256m', '--cpus', '1', '--user', '65534:65534',
    '--mount', `type=bind,source=${workspace},target=/workspace,readonly`,
    '--mount', `type=bind,source=${testsDir},target=/checks,readonly`,
    '-e', 'WORKSPACE=/workspace', image, 'node', '--test', `/checks/${file}`];
  const result = spawnSync(localDemo ? process.execPath : 'docker', localDemo ? ['--test', join(testsDir, file)] : args, {
    encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    ...(localDemo ? { env: { ...process.env, WORKSPACE: workspace } } : {}),
  });
  if (!localDemo && (result.error || result.signal)) spawnSync('docker', ['rm', '-f', name], { timeout: 10000 });
  if (result.error || result.signal || (!localDemo && [125, 126, 127].includes(result.status ?? -1))) {
    throw new Error(`Test infrastructure error: ${result.error?.message ?? result.stderr ?? result.signal}`);
  }
  return { passed: result.status === 0, exitCode: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', durationMs: Date.now() - started };
}

export function grade(workspace: string, testsDir: string, localDemo: boolean) {
  return { target: runTest(workspace, testsDir, 'target.test.mjs', localDemo), regression: runTest(workspace, testsDir, 'regression.test.mjs', localDemo) };
}
