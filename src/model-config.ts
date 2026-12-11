// Reloads only deployment-owned model settings between runs; credentials never enter saved sessions.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { loadConfig, loadModelSettings } from "./config.js";

const keys = ["ZUSE_API_KEY", "ZUSE_MODEL", "ZUSE_BASE_URL", "ZUSE_CONTEXT_WINDOW", "ZUSE_MAX_OUTPUT_TOKENS"] as const;

export class ModelConfigSource {
  private readonly overrides: NodeJS.ProcessEnv = {};
  private readonly fileBacked: boolean;
  constructor(private readonly file = ".env", env: NodeJS.ProcessEnv = process.env) {
    const initial = this.readFile();
    this.fileBacked = initial !== undefined;
    // Node's --env-file has already populated process.env. Retain genuinely external overrides,
    // but don't let that startup copy mask subsequent edits to the file.
    for (const key of keys) if (env[key] !== undefined && env[key] !== initial?.[key]) this.overrides[key] = env[key];
  }
  private readFile() {
    try { return parseEnv(readFileSync(this.file, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Cannot read model configuration; check the .env file.");
    }
  }
  private environment() {
    const current = this.readFile();
    if (this.fileBacked && !current) throw new Error("Model configuration file is missing; restore .env before starting another run.");
    return { ...current, ...this.overrides };
  }
  settings() { return loadModelSettings(this.environment()); }
  config() { return loadConfig(this.environment()); }
}
