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
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  const receive = useCallback((run: string, incoming: Activity[]) => {
    cache.current[run] = mergeEvents(cache.current[run] ?? [], incoming);
    setEvents({ ...cache.current });
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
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
            controller.signal,
          );
          if (!controller.signal.aborted) receive(run.id, batch);
        } while (batch.length === 1000 && !controller.signal.aborted);
        if (!activeRun(run) && !controller.signal.aborted)
          finished.current.add(run.id);
      } finally {
        loading.current.delete(run.id);
      }
    }
    async function poll() {
      try {
        const [saved, nextRuns, pending, published] = await Promise.all([
          api<Session>(`/sessions/${id}`, "GET", undefined, controller.signal),
          api<Run[]>(
            `/sessions/${id}/runs`,
            "GET",
            undefined,
            controller.signal,
          ),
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
        if (controller.signal.aborted) return;
        setSession(saved);
        setRuns(nextRuns);
        setQuestions(pending);
        setPublications(published);
        // Fetch recent turns first, with a small bound on parallel history reads.
        const backlog = [...nextRuns].reverse();
        for (let index = 0; index < backlog.length; index += 4)
          await Promise.all(backlog.slice(index, index + 4).map(loadEvents));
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
  }, [id, version, receive]);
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
    questions,
    publications,
    events,
    error,
    connection,
    refresh,
    live,
  };
}
