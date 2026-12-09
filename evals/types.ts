export interface Task {
  id: string;
  instruction: string;
  agentTimeoutMs: number;
}
export interface AgentResult {
  patch: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}
export interface TestResult {
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}
export interface EvalResult {
  taskId: string;
  status: 'passed' | 'failed' | 'error';
  durationMs: number;
  agentDurationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  baseline?: { target: TestResult; regression: TestResult };
  grading?: { target: TestResult; regression: TestResult };
  patch?: string;
  error?: string;
}
