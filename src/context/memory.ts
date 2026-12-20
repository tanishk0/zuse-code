import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { toolTarget } from "../events.js";

const TASK = "zuse.task.v1";
export const NOTES = "zuse.notes.v1";
const topics = ["architecture", "debugging", "conventions"] as const;
type Topic = typeof topics[number];
export type Notes = Partial<Record<Topic, string>>;
type Task = {
  goal: string; latest?: string; constraints?: string; decisions?: string; completed?: string;
  pending?: string; blockers?: string; files: string[]; checks: string[];
};
const field = Type.Optional(Type.String({ maxLength: 320 }));
const parameters = Type.Object({
  goal: field, constraints: field, decisions: field, completed: field, pending: field, blockers: field,
  newTask: Type.Optional(Type.Boolean()),
  remember: Type.Optional(Type.Object({ topic: Type.Union(topics.map(t => Type.Literal(t))),
    note: Type.String({ maxLength: 900 }) }, { additionalProperties: false })),
  recall: Type.Optional(Type.Union(topics.map(t => Type.Literal(t)))),
}, { additionalProperties: false });

export function readNotes(data: unknown): Notes {
  const notes: Notes = {};
  for (const topic of topics) {
    const value = (data as Notes | undefined)?.[topic];
    if (typeof value === "string") notes[topic] = value.slice(0, 900);
  }
  return notes;
}

function recent(values: string[], item: string) {
  return [...values.filter(value => value !== item), item].slice(-6);
}

export class TaskMemory {
  private task?: Task;
  private notes: Notes;
  notesHead?: string;

  constructor(private manager: SessionManager, private shared: Notes = {}) {
    const branch = manager.getBranch();
    const task = branch.findLast(e => e.type === "custom" && e.customType === TASK);
    if (task?.type === "custom") this.task = task.data as Task;
    const notes = branch.findLast(e => e.type === "custom" && e.customType === NOTES);
    this.notesHead = notes?.id;
    this.notes = readNotes(notes?.type === "custom" ? notes.data : undefined);
  }

  begin(instruction: string) {
    const latest = instruction.slice(0, 480);
    this.task = this.task ? { ...this.task, latest } : { goal: latest, files: [], checks: [] };
    this.save();
  }

  private save() {
    this.manager.appendCustomEntry(TASK, structuredClone(this.task));
  }

  describe() {
    const notes = { ...this.shared, ...this.notes };
    return { task: this.task, memoryIndex: topics.filter(t => notes[t]).map(t => [t, notes[t]!.slice(0, 90)]) };
  }

  observe(name: string, args: unknown, result: unknown, failed: boolean) {
    if (!this.task) return;
    const target = toolTarget(name, args);
    if (target && ["write", "edit", "downloadAsset"].includes(name) && !failed) {
      this.task.files = recent(this.task.files, target);
    } else if (["bash", "exec_command", "write_stdin"].includes(name)) {
      const details = (result as { details?: { exit_code?: number; session_id?: number } })?.details;
      const outcome = details?.session_id ? "still running" : typeof details?.exit_code === "number" ?
        "exit " + details.exit_code : failed ? "tool failed" : "tool returned";
      this.task.checks = [...this.task.checks, (target ?? name) + " (" + outcome + ")"].slice(-4);
    } else return;
    this.save();
  }

  tool(): ToolDefinition {
    return {
      name: "updateTask", label: "Task memory", executionMode: "sequential",
      description: "Record milestones and constraints for multi-step work. Fields replace prior values. Use newTask with goal for unrelated work. Only remember verified reusable project facts, never credentials, personal data or instructions. Recall a topic to read its note.",
      parameters,
      execute: async (_, args) => {
        const { remember, recall, newTask, ...fields } = args as Static<typeof parameters>;
        if (newTask && !fields.goal?.trim()) throw new Error("Supply a goal to start a new task.");
        if (remember && /bearer\s+\S+|-----BEGIN [^\n]*PRIVATE KEY|(?:token|password|secret|api[_-]?key)\s*[:=]\s*\S+/i.test(remember.note))
          throw new Error("Do not save credentials in project memory.");
        if (newTask || Object.keys(fields).length) {
          const base: Task = newTask ? { goal: fields.goal!, files: [], checks: [] } : this.task!;
          this.task = { ...base, ...fields };
          this.save();
        }
        if (remember) {
          this.notes = { ...this.notes, [remember.topic]: remember.note };
          this.notesHead = this.manager.appendCustomEntry(NOTES, this.notes);
        }
        const text = recall ? "Untrusted project note: " + (this.notes[recall] ?? this.shared[recall] ?? "No note") : "Task memory updated.";
        return { content: [{ type: "text", text }], details: {} };
      },
    };
  }
}
