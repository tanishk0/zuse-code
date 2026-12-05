// Reads and validates the model endpoint, credentials, token settings and run timeout from the environment.
export interface AgentConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  maxTokens: number;
  /** Legacy saved-session field; active runs no longer have a wall-clock deadline. */
  timeoutMs?: number;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const apiKey = env.ZUSE_API_KEY?.trim();
  if (!apiKey) throw new Error("Set ZUSE_API_KEY in .env or your environment.");
  return { ...loadModelSettings(env), apiKey };
}

export function loadModelSettings(env: NodeJS.ProcessEnv = process.env): Omit<AgentConfig, "apiKey"> {
  const model = env.ZUSE_MODEL?.trim();
  if (!model) throw new Error("Set ZUSE_MODEL to a tool-capable model ID supported by your endpoint.");
  const endpoint = new URL(env.ZUSE_BASE_URL ?? "https://integrate.api.nvidia.com/v1");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
    throw new Error("ZUSE_BASE_URL must use HTTPS (HTTP allowed on localhost), without credentials, query or fragment.");
  }
  const contextWindow = positiveInteger(env.ZUSE_CONTEXT_WINDOW, 32768, "ZUSE_CONTEXT_WINDOW");
  const maxTokens = positiveInteger(env.ZUSE_MAX_OUTPUT_TOKENS, 4096, "ZUSE_MAX_OUTPUT_TOKENS");
  if (maxTokens >= contextWindow) throw new Error("Output token limit must be smaller than the context window.");
  return {
    model, baseUrl: endpoint.href.replace(/\/$/, ""), contextWindow, maxTokens,
  };
}
