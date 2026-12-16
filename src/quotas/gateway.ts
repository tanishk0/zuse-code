// Wraps Pi's pinned streaming adapter with fenced admission, fixed upstream credentials and durable token reconciliation.
import { lazyStream, type AssistantMessageEvent, type StreamFunction } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { AgentConfig } from "../config.js";
import { HttpError } from "../db/repository.js";
import { Budgets } from "./budgets.js";
import { modelRequest } from "./request.js";
import { setTimeout as delay } from "node:timers/promises";

function retryDelay(attempt: number, header: string | null) {
  const value = header?.trim() ?? "";
  const requested = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  const wait = Math.max(1000 * 2 ** attempt, Number.isNaN(requested) ? 0 : requested);
  // Never retry sooner than requested or hold a worker indefinitely.
  return wait <= 120000 ? wait : undefined;
}

export function modelGateway(budgets: Budgets, config: AgentConfig, run: string, fence: string, notice?: (text: string) => void): StreamFunction {
  return (requested, context, options) => lazyStream(requested, async () => {
    // Send screenshots only on the turn that consumes them, including retries.
    const lastAssistant = context.messages.findLastIndex(message => message.role === "assistant");
    context = { ...context, messages: context.messages.map((message, index) =>
      index < lastAssistant && message.role === "toolResult" && message.toolName === "browser_screenshot"
        ? { ...message, content: message.content.filter(part => part.type === "text") } : message) };
    let started = false;
    async function* attempt(index: number): AsyncGenerator<AssistantMessageEvent, number | undefined> {
      let reservation: string | undefined;
      let request: ReturnType<typeof modelRequest> | undefined;
      let setupError: string | undefined;
      try {
        if (requested.id !== config.model || requested.baseUrl !== config.baseUrl || requested.api !== "openai-completions")
          throw new HttpError(403, "Selected model is not enabled by this deployment.");
        if (options?.signal?.aborted) throw new HttpError(409, "Model request cancelled before admission.");
        if (Buffer.byteLength(JSON.stringify(context)) > 2 * 1024 * 1024) throw new HttpError(413, "Model context exceeds the gateway payload limit.");
        // Reserve a complete context window: no unverified tokenizer estimate can under-reserve the request.
        reservation = await budgets.reserve(run, fence, config.model, config.contextWindow);
        request = modelRequest(budgets.limits.requestIdleTimeoutMs, options?.signal);
        const signal = request.signal;
        const transport = request;
        let sent = false, status = 0, output = false;
        let retryAfter: string | null = null;
        const upstream = openAICompletionsApi().streamSimple({ ...requested, baseUrl: config.baseUrl,
          contextWindow: config.contextWindow, maxTokens: config.maxTokens }, context, {
          apiKey: config.apiKey, signal, maxTokens: config.maxTokens, maxRetries: 0,
          // Header-only fallback stays behind our watchdog so inactivity gets an accurate error.
          timeoutMs: budgets.limits.requestIdleTimeoutMs + 30000,
          onPayload: (payload) => {
            const body = payload as { messages: unknown[]; tools?: unknown[] };
            // UTF-8 bytes overestimate text tokens; add explicit headroom for chat/template framing.
            // Base64 is transport data. Allow 4096 tokens per image.
            let images = 0;
            const text = JSON.stringify(payload, (key, value) => {
              if (key !== "image_url" || !/^data:image\/(jpeg|png|webp);base64,/.test(value?.url)) return value;
              images++;
              return "";
            });
            const bound = Buffer.byteLength(text) + 4096 * (1 + images) + 32 * (body.messages.length + (body.tools?.length ?? 0));
            if (bound + config.maxTokens > config.contextWindow) {
              setupError = "The saved conversation or instruction exceeds this model's input budget. Files and history are preserved; choose a model with a larger context window or shorten the instruction and continue in the same session.";
              throw new Error(setupError);
            }
          },
          fetch: async (...args) => {
            sent = true;
            const response = await transport.fetch(...args);
            status = response.status;
            retryAfter = response.headers.get("retry-after");
            return response;
          },
        });
        const id = reservation;
        let settled = false;
        let renewing = false, leaseLost = false;
        let renewal: Promise<void> = Promise.resolve();
        const heartbeat = setInterval(() => {
          if (renewing || settled) return;
          renewing = true;
          renewal = budgets.renew(id, run, fence).then((owned) => {
            if (!owned && !settled) { leaseLost = true; transport.abort(); }
          }).catch(() => { if (!settled) { leaseLost = true; transport.abort(); } })
            .finally(() => { renewing = false; });
        }, Math.max(50, Math.min(10000, Math.floor(budgets.limits.requestIdleTimeoutMs / 3))));
        try {
          for await (const event of upstream) {
            if (event.type === "start") {
              if (started) continue;
              started = true;
            } else if (event.type !== "error" && event.type !== "done") output = true;
            if (event.type === "done" || event.type === "error") {
              const message = event.type === "done" ? event.message : event.error;
              // Only a confirmed HTTP rejection before generation releases the
              // reservation. Error text alone is not proof that no tokens ran.
              const reported = event.type === "done" && message.usage.totalTokens > 0 ? message.usage.totalTokens : undefined;
              const rejected = !output && event.type === "error" && [401, 403, 429].includes(status);
              await budgets.settle(id, !sent || rejected ? 0 : reported);
              settled = true;
              if (event.type === "error") {
                const transient = status === 0 || status === 408 || status === 429 ||
                  (status >= 500 && status <= 504) || (status === 200 && (transport.timeout || transport.disconnected));
                if (index < 2 && sent && transient && !output && !leaseLost && !options?.signal?.aborted) {
                  const wait = retryDelay(index, retryAfter);
                  if (wait !== undefined) return wait;
                }
                const providerError = message.errorMessage ?? "";
                message.errorMessage = leaseLost
                ? "Model reservation lease lost; execution stopped without replaying tools. Saved work remains available."
                : status === 401
                ? "The model provider rejected the API key (HTTP 401). Update ZUSE_API_KEY and continue in this session. Files and history are preserved."
                : status === 403
                ? "The model provider denied access (HTTP 403). Check that ZUSE_API_KEY has access to the configured model and endpoint, then continue in this session. Files and history are preserved."
                : status === 429
                ? "The model provider is rate limiting requests. Wait before continuing in this session."
                : transport.timeout
                ? "Model request timed out: no stream data arrived within the inactivity limit. Saved work remains available; send a follow-up to continue."
                : !sent
                ? setupError ?? "Model request setup failed before contacting the provider. Check the current model configuration; files and history are preserved."
                : /\b401\b|unauthorized|invalid.*api.?key|incorrect.*api.?key/i.test(providerError)
                ? "The provider rejected the API key. Update ZUSE_API_KEY and continue in this session; files and history are preserved. Uncertain usage remains reserved."
                : /\b404\b|model.*(not found|does not exist|not available)/i.test(providerError)
                ? "The configured model or endpoint is unavailable. Update ZUSE_MODEL and ZUSE_BASE_URL and continue in this session; files and history are preserved."
                : "Model request failed or was interrupted; uncertain usage remains reserved. Files and history are preserved; check the provider configuration and send a follow-up.";
              }
            }
            yield event;
          }
        } catch {
          throw new Error("Model gateway could not commit usage; the conservative reservation is retained.");
        } finally {
          clearInterval(heartbeat);
          transport.dispose();
          await renewal;
          if (!settled) await budgets.settle(id).catch(() => {});
          reservation = undefined;
        }
        return undefined;
      } catch (error) {
        request?.dispose();
        if (reservation) await budgets.settle(reservation).catch(() => {});
        throw new Error(error instanceof HttpError ? error.message : "Model gateway unavailable; no further model calls were admitted.");
      }
    }
    return (async function* () {
      for (let index = 0; ; index++) {
        const wait = yield* attempt(index);
        if (wait === undefined) return;
        notice?.(`Model temporarily unavailable. Retrying in ${Math.ceil(wait / 1000)}s (attempt ${index + 2}/3).`);
        await delay(wait, undefined, { signal: options?.signal });
      }
    })();
  }, undefined, options?.signal);
}
