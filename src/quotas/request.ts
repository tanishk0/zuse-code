// Stops only inactive model connections; ongoing response bytes keep the request alive without an elapsed-time cap.
export function modelRequest(
  idleMs: number,
  parent?: AbortSignal,
) {
  const controller = new AbortController();
  let reason: "inactivity" | undefined;
  let disconnected = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const expire = (cause: typeof reason) => {
    reason = cause;
    controller.abort(
      new DOMException("Model request timed out", "TimeoutError"),
    );
  };
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => expire("inactivity"), idleMs);
  };
  const signal = AbortSignal.any([
    controller.signal,
    ...(parent ? [parent] : []),
  ]);
  const transport: typeof fetch = async (input, init) => {
    touch();
    const response = await fetch(input, {
      ...init,
      signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
    });
    touch();
    if (!response.body) {
      clearTimeout(idle);
      return response;
    }
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        try {
          const next = await reader.read();
          if (next.done) {
            clearTimeout(idle);
            stream.close();
            reader.releaseLock();
          } else {
            if (next.value.byteLength) touch();
            stream.enqueue(next.value);
          }
        } catch (error) {
          disconnected = true;
          clearTimeout(idle);
          stream.error(error);
        }
      },
      async cancel(cause) {
        clearTimeout(idle);
        await reader.cancel(cause);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return {
    signal,
    fetch: transport,
    abort() { controller.abort(new Error("Model reservation lease lost.")); },
    get timeout() {
      return reason;
    },
    get disconnected() { return disconnected; },
    dispose() {
      clearTimeout(idle);
    },
  };
}
