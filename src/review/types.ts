// Defines the immutable, binary-safe review artifact and the exact destination presented for publishing approval.
export interface TreeFile { path: string; mode: "100644" | "100755" | "120000"; sha: string; type: "blob" }
export interface ChangedFile { status: string; path: string; previousPath?: string; additions: number | null; deletions: number | null; binary: boolean }
export interface ReviewArtifact {
  draft?: { title: string; body: string; push?: boolean };
  version: 1; baseSha: string; treeSha: string; patch: string;
  files: ChangedFile[]; tree: TreeFile[]; blobs: Array<{ sha: string; content: string }>;
  summary: string; agentReport?: string; verification: { source: string; commands: Array<{ command: string; toolError: boolean; output: string }>; note: string };
}
export interface PublishPlan {
  push?: boolean; previousHead?: string; mergeParent?: string;
  draft?: boolean;
  mode: "direct" | "fork"; upstream: string; upstreamId: number; baseBranch: string;
  destination: string; destinationId: number | null; installationId: number;
  branch: string; expectedHead: string | null; createFork: boolean; workflows: boolean;
  title: string; body: string; date: string;
}
