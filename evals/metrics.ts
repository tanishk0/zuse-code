import type { EvalResult } from './types.ts';
export function summarize(results: EvalResult[]) {
  const passed = results.filter(r => r.status === 'passed').length;
  const failed = results.filter(r => r.status === 'failed').length;
  const errors = results.filter(r => r.status === 'error').length;
  const sumKnown = (key: 'inputTokens' | 'outputTokens' | 'costUsd') => {
    const values = results.map(r => r[key]).filter((v): v is number => typeof v === 'number');
    return { total: values.length ? values.reduce((a, b) => a + b, 0) : null, reportedRuns: values.length };
  };
  return { tasks: results.length, passed, failed, errors,
    successRate: results.length ? passed / results.length : null,
    gradedSuccessRate: passed + failed ? passed / (passed + failed) : null,
    averageDurationMs: results.length ? results.reduce((a, r) => a + r.durationMs, 0) / results.length : null,
    inputTokens: sumKnown('inputTokens'), outputTokens: sumKnown('outputTokens'), costUsd: sumKnown('costUsd') };
}
