// Defines the browser's public API contracts; credentials and internal storage objects never belong here.
export interface User {
  id: string;
  development?: boolean;
  github?: { login: string };
}
export interface Source {
  issueNumber?: number;
  fullName: string;
  baseBranch: string;
  taskBranch: string;
  installationId: number | null;
}
export interface Session {
  id: string;
  title: string;
  repository: Source | null;
  workspace_ref: string;
  model_config: { model: string };
  status: string;
  recovery?: string;
  checkpoint_id: string;
  updated_at: string;
  last_run_status?: string;
}
export interface Run {
  id: string;
  question?: string;
  answer?: string;
  image_count?: number;
  instruction: string;
  status: string;
  error?: string;
  cancel_requested?: boolean;
  continuation_of?: string;
  created_at: string;
}
export interface Activity {
  sequence: string;
  type: string;
  payload: {
    text?: string;
    id?: string;
    name?: string;
    isError?: boolean;
    status?: string;
    error?: string;
  };
  created_at: string;
}
export interface Question {
  id: string;
  run_id: string;
  question: string;
  options: string[];
  status: string;
  answer?: string;
}
export interface Usage {
  tokens: {
    hourly: number;
    weekly: number;
    hourlyLimit: number;
    weeklyLimit: number;
    hourlyRemaining: number;
    weeklyRemaining: number;
  };
  resets: { hourly: string; weekly: string };
  storedBytes: number;
  accounting: string;
}
export interface Installation {
  id: number;
  account: string;
}
export interface Repo {
  id: number;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  canPush: boolean;
}
export interface Review {
  draft?: { title: string; body: string };
  id: string;
  checkpoint_id: string;
  revision: string;
  summary: string;
  agentReport?: string;
  files: {
    path: string;
    previousPath?: string;
    status: string;
    binary: boolean;
    additions: number | null;
    deletions: number | null;
  }[];
  verification: {
    note: string;
    commands: { command: string; toolError: boolean; output: string }[];
  };
}
export interface Publication {
  created_at: string;
  id: string;
  review_id: string;
  approval_hash: string;
  status: string;
  error?: string;
  pr_url?: string;
  plan: {
    mode: string;
    destination: string;
    upstream: string;
    baseBranch: string;
    branch: string;
    expectedHead: string | null;
    createFork: boolean;
    workflows: boolean;
    title: string;
    body: string;
    installationId: number;
  };
}
export const activeRun = (run?: Run) =>
  !!run && ["queued", "running"].includes(run.status);
export const busyPublication = (p: Publication) =>
  ["queued", "running"].includes(p.status);
