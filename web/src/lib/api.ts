// Calls the same-origin API and consumes replayable SSE with a per-tab development credential only.
import type { Activity } from "../types";
let token = sessionStorage.getItem("zuse.development.token") ?? "";
export function developmentToken(value: string) {
  token = value;
  if (value) sessionStorage.setItem("zuse.development.token", value);
  else sessionStorage.removeItem("zuse.development.token");
}
export function usageMessage(message: string) {
  // Older runs stored a generic refusal without a reset timestamp.
  if (
    /token (allowance|limit)|model reservation|usage remains reserved|conservative reservation/i.test(
      message,
    )
  ) {
    return /allowance|limit/i.test(message)
      ? "Usage limit reached. Check Usage & limits for reset times."
      : "The request was interrupted. Saved work remains available.";
  }
  return message.replace(
    /(Hourly|Weekly) usage limit reached\. Resets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\./g,
    (_, period, time) =>
      period +
      " usage limit reached. Resets " +
      new Date(time).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }) +
      ".",
  );
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(usageMessage(message));
  }
}
function headers(extra: Record<string, string> = {}) {
  return { ...extra, ...(token ? { authorization: `Bearer ${token}` } : {}) };
}
export async function response(path: string, init: RequestInit = {}) {
  const result = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: headers((init.headers as Record<string, string>) ?? {}),
  });
  if (!result.ok) {
    const body = await result.json().catch(() => ({}));
    if (result.status === 401 && path !== "/auth/me")
      window.dispatchEvent(new Event("zuse:unauthorized"));
    throw new ApiError(
      result.status,
      body.error ?? `Request failed (${result.status}).`,
    );
  }
  return result;
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const result = await response(path, {
    method,
    signal,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  return result.status === 204 ? (undefined as T) : result.json();
}
// Keep one unconfirmed submission per tab and session without saving prompt text.
export async function submitInstruction(
  session: string,
  instruction: string,
  images: string[] = [],
) {
  if (!instruction && images.length)
    instruction = "Describe the attached images.";
  const key = `zuse.pending.${session}`;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      images.length ? JSON.stringify([instruction, images]) : instruction,
    ),
  );
  const fingerprint = new Uint8Array(hash).join(".");
  const [previous, id] = (sessionStorage.getItem(key) ?? "").split(":");
  const requestId = previous === fingerprint && id ? id : crypto.randomUUID();
  const pending = `${fingerprint}:${requestId}`;
  sessionStorage.setItem(key, pending);
  await api(`/sessions/${session}/runs`, "POST", {
    instruction,
    requestId,
    ...(images.length && { images }),
  });
  if (sessionStorage.getItem(key) === pending) sessionStorage.removeItem(key);
}

export async function allPages<T>(
  path: string,
  field: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const values: T[] = [];
  for (let page: number | null = 1; page;) {
    const data: { nextPage: number | null; [key: string]: unknown } = await api(
      `${path}${path.includes("?") ? "&" : "?"}page=${page}`,
      "GET",
      undefined,
      signal,
    );
    values.push(...(data[field] as T[]));
    page = data.nextPage;
    if (page && page > 100)
      throw new Error("Too many results. Narrow your selection.");
  }
  return values;
}
export function mergeEvents(current: Activity[], incoming: Activity[]) {
  return [
    ...new Map(
      [...current, ...incoming].map((item) => [item.sequence, item]),
    ).values(),
  ].sort((a, b) => (BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1));
}
export async function readStream(
  run: string,
  after: string,
  signal: AbortSignal,
  receive: (event: Activity) => void,
) {
  const result = await response(`/runs/${run}/events?after=${after}`, {
    signal,
    headers: { accept: "text/event-stream" },
  });
  const reader = result.body!.getReader(),
    decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) !== -1) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        if (frame.startsWith("event: end")) return;
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        if (data && !frame.startsWith("event:"))
          receive(JSON.parse(data) as Activity);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
