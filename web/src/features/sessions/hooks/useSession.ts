// Restores persisted run timelines and pending interactions, then follows active work without replaying commands.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, mergeEvents, readStream } from "../../../lib/api";
import {
  activeRun,
  type Activity,
  type Publication,
  type Question,
  type Run,
  type Session,
} from "../../../types";

const pageSize = 20;

async function runPage(id: string, signal: AbortSignal, before?: string) {
  // One extra row tells us whether another page exists without a count query.
  const rows = await api<Run[]>(
    `/sessions/${id}/runs?limit=${pageSize + 1}${before ? "&before=" + before : ""}`,
    "GET",
    undefined,
    signal,
  );
  return { turns: rows.slice(-pageSize), more: rows.length > pageSize };
}

export function useSession(id: string) {
  const [session, setSession] = useState<Session>();
  const [runs, setRuns] = useState<Run[]>([]),
    [questions, setQuestions] = useState<Question[]>([]);
  const [publications, setPublications] = useState<Publication[]>([]),
    [events, setEvents] = useState<Record<string, Activity[]>>({});
  const [error, setError] = useState(""),
    [connection, setConnection] = useState("Connecting");
  const cache = useRef<Record<string, Activity[]>>({});
  const finished = useRef(new Set<string>()),
    loading = useRef(new Set<string>());
  const [version, setVersion] = useState(0);
  const [hasOlder, setHasOlder] = useState(false);
  const [olderStatus, setOlderStatus] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const olderRequest = useRef<AbortController | null>(null);
  const newest = useRef<string | undefined>(undefined);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  const receive = useCallback((run: string, incoming: Activity[]) => {
    cache.current[run] = mergeEvents(cache.current[run] ?? [], incoming);
    setEvents({ ...cache.current });
  }, []);
  const loadActivity = useCallback(
    async (turns: Run[], signal: AbortSignal, prepend = false) => {
      async function loadEvents(run: Run) {
        if (finished.current.has(run.id) || loading.current.has(run.id)) return;
        loading.current.add(run.id);
        try {
          let batch: Activity[];
          do {
            const cursor = cache.current[run.id]?.at(-1)?.sequence ?? "0";
            batch = await api<Activity[]>(
              `/runs/${run.id}/events?after=${cursor}`,
              "GET",
              undefined,
              signal,
            );
            if (!signal.aborted) {
              if (prepend)
                cache.current[run.id] = mergeEvents(
                  cache.current[run.id] ?? [],
                  batch,
                );
              else receive(run.id, batch);
            }
          } while (batch.length === 1000 && !signal.aborted);
          if (!activeRun(run) && !signal.aborted) finished.current.add(run.id);
        } finally {
          loading.current.delete(run.id);
        }
      }
      const backlog = [...turns].reverse();
      for (let index = 0; index < backlog.length && !signal.aborted; index += 4)
        await Promise.all(backlog.slice(index, index + 4).map(loadEvents));
    },
    [receive],
  );
  useEffect(() => () => olderRequest.current?.abort(), [id]);
  async function loadOlder() {
    if (!hasOlder || olderRequest.current || !runs.length) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setOlderStatus("loading");
    try {
      const page = await runPage(id, controller.signal, runs[0]!.id);
      // Finish layout-changing activity reads before inserting turns above the viewport.
      await loadActivity(page.turns, controller.signal, true);
      if (controller.signal.aborted) return;
      setEvents({ ...cache.current });
      setRuns((current) => [...page.turns, ...current]);
      setHasOlder(page.more);
      setOlderStatus("idle");
    } catch {
      if (!controller.signal.aborted) {
        controller.abort();
        setOlderStatus("error");
      }
    } finally {
      olderRequest.current = null;
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const [saved, latest, pending, published] = await Promise.all([
          api<Session>(`/sessions/${id}`, "GET", undefined, controller.signal),
          runPage(id, controller.signal),
          api<Question[]>(
            `/sessions/${id}/questions`,
            "GET",
            undefined,
            controller.signal,
          ),
          api<Publication[]>(
            `/sessions/${id}/publications`,
            "GET",
            undefined,
            controller.signal,
          ),
        ]);
        // Catch up after a long disconnect without dropping previously loaded pages.
        let { turns, more } = latest;
        while (
          newest.current &&
          more &&
          !turns.some((run) => run.id === newest.current)
        ) {
          const page = await runPage(id, controller.signal, turns[0]!.id);
          turns = [...page.turns, ...turns];
          more = page.more;
        }
        if (controller.signal.aborted) return;
        if (!newest.current) setHasOlder(more);
        newest.current = turns.at(-1)?.id;
        setSession(saved);
        setRuns((current) => {
          const overlap = current.findIndex((run) => run.id === turns[0]?.id);
          return overlap < 0 ? turns : [...current.slice(0, overlap), ...turns];
        });
        setQuestions(pending);
        setPublications(published);
        await loadActivity(turns, controller.signal);
        if (!controller.signal.aborted) setError("");
      } catch (e) {
        if (!controller.signal.aborted)
          setError(
            e instanceof Error ? e.message : "Connection lost. Retrying…",
          );
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => {
            void poll();
          }, 3000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, version, loadActivity]);
  const live = [...runs].reverse().find(activeRun);
  useEffect(() => {
    if (!live) {
      setConnection("Saved");
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function connect() {
      try {
        setConnection("Live");
        await readStream(
          live!.id,
          cache.current[live!.id]?.at(-1)?.sequence ?? "0",
          controller.signal,
          (event) => receive(live!.id, [event]),
        );
      } catch {
        if (!controller.signal.aborted) setConnection("Reconnecting");
      }
      if (!controller.signal.aborted)
        timer = setTimeout(() => {
          void connect();
        }, 1500);
    }
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [live?.id, receive]);
  return {
    session,
    runs,
    hasOlder,
    loadOlder,
    olderStatus,
    questions,
    publications,
    events,
    error,
    connection,
    refresh,
    live,
  };
}
