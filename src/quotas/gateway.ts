// Wraps Pi's pinned streaming adapter with fenced admission, fixed upstream credentials and durable token reconciliation.
import { lazyStream, type AssistantMessageEvent, type StreamFunction } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { AgentConfig } from "../config.js";
import { HttpError } from "../db/repository.js";
import { Budgets } from "./budgets.js";

export function modelGateway(budgets: Budgets, config: AgentConfig, run: string, fence: string): StreamFunction {
  return (requested, context, options) => lazyStream(requested, async () => {
    let reservation: string | undefined;
    try {
      if (requested.id !== config.model || requested.baseUrl !== config.baseUrl || requested.api !== "openai-completions")
        throw new HttpError(403, "Selected model is not enabled by this deployment.");
      if (options?.signal?.aborted) throw new HttpError(409, "Model request cancelled before admission.");
      if (Buffer.byteLength(JSON.stringify(context)) > 2 * 1024 * 1024) throw new HttpError(413, "Model context exceeds the gateway payload limit.");
      // Reserve a complete context window: no unverified tokenizer estimate can under-reserve the request.
      reservation = await budgets.reserve(run, fence, config.model, config.contextWindow);
      const signal = AbortSignal.any([AbortSignal.timeout(budgets.limits.requestTimeoutMs), ...(options?.signal ? [options.signal] : [])]);
      let sent = false;
      const upstream = openAICompletionsApi().streamSimple({ ...requested, baseUrl: config.baseUrl,
        contextWindow: config.contextWindow, maxTokens: config.maxTokens }, context, {
        apiKey: config.apiKey, signal, maxTokens: config.maxTokens, maxRetries: 0,
        timeoutMs: budgets.limits.requestTimeoutMs,
        onPayload: (payload) => {
          const body = payload as { messages: unknown[]; tools?: unknown[] };
          // UTF-8 bytes overestimate text tokens; add explicit headroom for chat/template framing.
          const bound = Buffer.byteLength(JSON.stringify(payload)) + 4096 + 32 * (body.messages.length + (body.tools?.length ?? 0));
          if (bound + config.maxTokens > config.contextWindow)
            throw new Error("Context exceeds the conservative gateway input bound; reduce the instruction/context or increase the configured context window and allowance.");
        },
        fetch: async (...args) => { sent = true; return fetch(...args); },
      });
      const id = reservation;
      return (async function* (): AsyncGenerator<AssistantMessageEvent> {
        let settled = false;
        try {
          for await (const event of upstream) {
            if (event.type === "done" || event.type === "error") {
              const message = event.type === "done" ? event.message : event.error;
              // Missing usage and interrupted/error responses retain the complete conservative reservation.
              const reported = event.type === "done" && message.usage.totalTokens > 0 ? message.usage.totalTokens : undefined;
              await budgets.settle(id, sent ? reported : 0);
              settled = true;
              if (event.type === "error") message.errorMessage = sent
                ? "Model request failed or was interrupted; uncertain usage remains reserved."
                : "Model context or request setup exceeded gateway constraints; no upstream request was sent.";
            }
            yield event;
          }
        } catch {
          throw new Error("Model gateway could not commit usage; the conservative reservation is retained.");
        } finally {
          if (!settled) await budgets.settle(id).catch(() => {});
        }
      })();
    } catch (error) {
      if (reservation) await budgets.settle(reservation).catch(() => {});
      throw new Error(error instanceof HttpError ? error.message : "Model gateway unavailable; no further model calls were admitted.");
    }
  }, undefined, options?.signal);
}
