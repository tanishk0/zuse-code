// Stops repeated tool failures; successful reads and checks may repeat legitimately.
import { createHash } from "node:crypto";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
export class RepeatedToolGuard {
  private previous?: string;
  private repeats = 0;
  private offlineFailures = 0;
  observe(name: string, args: unknown, result: unknown, isError: boolean) {
    if (!isError) {
      this.previous = undefined; this.repeats = 0;
      // Inspecting a file does not make an unavailable registry reachable.
      if (["write", "edit", "askUser", "installDependencies"].includes(name)) this.offlineFailures = 0;
      return undefined;
    }
    // npm gives the same failure a new debug-log filename each time.
    const content = result && typeof result === "object" && "content" in result ? result.content : result;
    // Execution timing/transport metadata can change even while the model-visible result repeats.
    const encoded = (JSON.stringify(canonical(content)) ?? "null").replace(/[^"\\]*debug-\d+\.log/g, "[npm debug log]");
    // Different npm flags do not change the missing network capability. Count these
    // attempts across intervening inspections, rather than only matching exact commands.
    if (["bash", "exec_command", "write_stdin"].includes(name) && isError && /ENOTCACHED/.test(encoded) && /Sandbox capability:/.test(encoded)) {
      if (++this.offlineFailures >= 3) return "offline-install" as const;
    }
    const key = createHash("sha256").update(JSON.stringify([name, canonical(args), encoded, isError])).digest("hex");
    this.repeats = key === this.previous ? this.repeats + 1 : 1;
    this.previous = key;
    return this.repeats >= 3 ? "identical-failure" as const : undefined;
  }
}
