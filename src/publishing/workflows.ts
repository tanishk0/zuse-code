// Detects workflow permissions for both the reviewed net diff and incremental reversions of a previously published tree.
import type { ReviewArtifact } from "../review/types.js";
export function needsWorkflowGrant(current: Pick<ReviewArtifact, "files" | "tree">, previous?: Pick<ReviewArtifact, "tree">) {
  if (current.files.some((file) => [file.path, file.previousPath].some((path) => path?.startsWith(".github/workflows/")))) return true;
  if (!previous) return false;
  const older = new Map(previous.tree.filter((file) => file.path.startsWith(".github/workflows/")).map((file) => [file.path, `${file.mode}:${file.sha}`]));
  const newer = new Map(current.tree.filter((file) => file.path.startsWith(".github/workflows/")).map((file) => [file.path, `${file.mode}:${file.sha}`]));
  return [...new Set([...older.keys(), ...newer.keys()])].some((path) => older.get(path) !== newer.get(path));
}
