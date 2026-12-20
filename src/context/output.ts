import { createHash } from "node:crypto";
import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OUTPUT = "zuse.output.v1";
export class ToolOutput {
  private references = new Map<string, string>();
  private sizes: Record<string, { original: number; preview: number }> = {};
  constructor(private manager: SessionManager, private limit: number) {}

  takeSizes() {
    const sizes = this.sizes;
    this.sizes = {};
    return sizes;
  }

  wrap(tool: ToolDefinition): ToolDefinition {
    if (!["read", "ls", "find", "grep", "exec_command", "write_stdin", "bash", "webFetch", "webSearch",
      "browser_snapshot", "browser_interact", "delegate", "installDependencies"].includes(tool.name)) return tool;
    return { ...tool, execute: async (...args) => {
      const result = await tool.execute(...args);
      const content = result.content.map(part => {
        if (part.type !== "text" || part.text.length <= this.limit) return part;
        const text = part.text;
        const digest = createHash("sha256").update(text).digest("hex");
        const previous = this.references.get(digest);
        const id = previous ?? this.manager.appendCustomEntry(OUTPUT, text);
        this.references.set(digest, id);
        const n = Math.floor(this.limit / 2);
        const hint = "[readOutput id=" + id + ", " + text.length + " characters, offset starts at 0]";
        const failures = text.slice(n, -n).split("\n").filter(line => /\b(error|failed|failure|exception)\b/i.test(line))
          .slice(0, 3).map(line => line.slice(0, 160)).join("\n");
        // Keep failed results stable for the repeated-tool guard.
        const preview = previous && !result.isError ? "Identical output. " + hint :
          text.slice(0, n) + "\n… " + hint + "\n" + failures + "\n…\n" + text.slice(-n);
        const sizes = this.sizes[tool.name] ??= { original: 0, preview: 0 };
        sizes.original += Buffer.byteLength(text);
        sizes.preview += Buffer.byteLength(preview);
        return { type: "text" as const, text: preview };
      });
      return { ...result, content };
    } };
  }

  tool(): ToolDefinition {
    return {
      name: "readOutput", label: "Read saved output", executionMode: "sequential",
      description: "Read a page of saved tool text by id and zero-based character offset.",
      parameters: Type.Object({ id: Type.String({ maxLength: 80 }), offset: Type.Optional(Type.Integer({ minimum: 0 })) },
        { additionalProperties: false }),
      execute: async (_, args) => {
        const { id, offset = 0 } = args as { id: string; offset?: number };
        const entry = this.manager.getBranch().find(e => e.id === id);
        if (entry?.type !== "custom" || entry.customType !== OUTPUT || typeof entry.data !== "string")
          throw new Error("No saved output with this id on this branch.");
        const end = offset + this.limit;
        const page = entry.data.slice(offset, end) + (end < entry.data.length ? "\n[Next offset " + end + "]" : "\n[End]");
        return { content: [{ type: "text", text: page }], details: {} };
      },
    };
  }
}
