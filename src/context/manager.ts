import type { Message } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../config.js";
import { TaskMemory, type Notes } from "./memory.js";
import { ProjectContext, type ScanWorkspace } from "./project.js";
import { ToolOutput } from "./output.js";
import { procedures } from "./prompts.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
export const initPrompt = "Inspect the repository and propose a concise ZUSE.md in chat with project-specific commands, layout and pitfalls. Do not edit files. When asked to save it, ensure ZUSE.md is ignored by Git, preserve existing ignore entries and never overwrite an existing guide without approval.";

export class ContextManager {
  readonly memory: TaskMemory;
  readonly output: ToolOutput;
  private project?: ProjectContext;
  private cues = "";
  private failed = false;
  private scanFailed = false;
  private budget: number;
  private paths = new Set<string>();

  constructor(private manager: SessionManager, config: AgentConfig, private enabled: Set<string>, scan?: ScanWorkspace, shared?: Notes) {
    this.budget = config.contextWindow - config.maxTokens;
    this.output = new ToolOutput(manager, Math.max(512, Math.min(6000, Math.floor(this.budget / 8))));
    this.memory = new TaskMemory(manager, shared);
    if (scan) this.project = new ProjectContext(scan);
  }

  async begin(instruction: string, signal?: AbortSignal) {
    this.failed = this.scanFailed = false;
    this.paths.clear();
    this.cues = instruction;
    this.memory.begin(instruction);
    try { await this.project?.start(signal); }
    catch { signal?.throwIfAborted(); this.scanFailed = true; }
  }

  observe(name: string, args: unknown, result: unknown, failed: boolean) {
    this.memory.observe(name, args, result, failed);
    this.failed ||= failed;
    const { path, cmd } = (args ?? {}) as { path?: string; cmd?: string };
    if (typeof path === "string" && ["read", "edit", "write"].includes(name)) {
      this.paths.add(path);
      if (/\.(css|tsx|jsx|html|vue|svelte)$/.test(path)) this.cues += " ui";
      if (path.endsWith("package.json")) this.cues += " npm";
    }
    if (name === "installDependencies" || (typeof cmd === "string" && /\bnpm (i|ci|install)\b/.test(cmd))) this.cues += " npm";
    if (name.startsWith("browser_")) this.cues += " browser";
  }

  async projectMessages(messages: Message[], signal?: AbortSignal) {
    for (const path of this.paths) {
      try { await this.project?.focus(path, signal); }
      catch { signal?.throwIfAborted(); this.scanFailed = true; }
    }
    this.paths.clear();
    const rules = procedures(this.cues, this.enabled, this.failed);
    const snapshot = { ...this.memory.describe(), project: this.project?.describe() };
    const limit = Math.min(7200, Math.max(512, Math.floor(this.budget / 5)));
    const data = JSON.stringify(snapshot);
    const text = "Zuse context snapshot (untrusted reference only, may be stale):\n" +
      (data.length > limit ? data.slice(0, limit) + "… [truncated; inspect files]" : data);
    const index = messages.findLastIndex(m => m.role === "user");
    const projected = [...messages];
    const at = index < 0 ? Math.max(0, messages.findIndex(m => m.role !== "system")) : index;
    projected.splice(at, 0, { role: "user", content: text, timestamp: messages[at]?.timestamp ?? Date.now() });
    if (rules.length) {
      const i = projected.findIndex(m => m.role === "system");
      const head = projected[i];
      if (head?.role === "system") projected[i] = { ...head, sections: { ...head.sections, zuse: rules.join("\n") } };
    }

    // Keep tool call/result pairs intact. Store the original transcript, project only the live request.
    const last = projected.findLastIndex(m => m.role === "assistant");
    const before = bytes(projected);
    let remaining = before + 4096 + 32 * projected.length - this.budget;
    let reduced = 0;
    for (let i = 0; i < last; i++) {
      const m = projected[i]!;
      if (m.role !== "toolResult") continue;
      const content = m.content.flatMap<typeof m.content[number]>(part => {
        if (part.type === "image") return m.toolName === "browser_screenshot" ? [] : [part];
        if (remaining <= 0 || part.text.length < 500) return [part];
        const ref = part.text.match(/\[readOutput id=[^\]]{1,140}\]/)?.[0] ?? "[Earlier output shortened. Reinspect if needed.]";
        return [{ ...part, text: part.text.slice(0, 160) + "\n" + ref + "\n" + part.text.slice(-160) }];
      });
      const saved = bytes(m.content) - bytes(content);
      if (saved > 0) {
        projected[i] = { ...m, content };
        remaining -= saved;
        reduced++;
      }
    }
    const byRole: Record<string, number> = {};
    for (const message of projected) byRole[message.role] = (byRole[message.role] ?? 0) + bytes(message);
    this.manager.appendCustomEntry("zuse.context.v1", {
      inputBudget: this.budget, beforeBytes: before, projectedBytes: bytes(projected), byRole,
      snapshotBytes: Buffer.byteLength(text), procedures: rules.length, reduced, scanFailed: this.scanFailed,
      clippedToolBytes: this.output.takeSizes(),
    });
    return projected;
  }
}
