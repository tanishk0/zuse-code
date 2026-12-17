import {
  createContext,
  useContext,
  useEffect,
  useState,
  useRef,
  type ReactNode,
} from "react";
import type { Session } from "../../types";

export const defaults = { saveDrafts: false, draftPR: false, alerts: false };
export type Options = typeof defaults;
export type Preferences = Options & { pinned: string[]; hidden: string[] };
const initial: Preferences = { ...defaults, pinned: [], hidden: [] };

function readPreferences(key: string): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
    const names = (list: unknown) =>
      Array.isArray(list) ? list.filter((n) => typeof n === "string") : [];
    return {
      saveDrafts: stored.saveDrafts === true,
      draftPR: stored.draftPR === true,
      alerts: stored.alerts === true,
      pinned: names(stored.pinned),
      hidden: names(stored.hidden),
    };
  } catch {
    return initial;
  }
}

const Context = createContext<{
  settings: Preferences;
  save: (value: Partial<Preferences>) => boolean;
  reportError: (message: string) => void;
  clear: () => void;
  prefix: string;
} | null>(null);
export const usePreferences = () => useContext(Context)!;

export function PreferencesProvider({
  user,
  children,
}: {
  user: string;
  children: ReactNode;
}) {
  const key = "zuse.workspace." + user;
  const prefix = key + ".draft.";
  const [settings, setSettings] = useState(() => readPreferences(key));
  const [error, setError] = useState("");
  function save(value: Partial<Preferences>) {
    const next = { ...settings, ...value };
    try {
      localStorage.setItem(key, JSON.stringify(next));
      if (!next.saveDrafts) clear();
      setError("");
      setSettings(next);
      return true;
    } catch {
      setError(
        "Could not save browser settings. Check your storage permissions.",
      );
      return false;
    }
  }
  function clear() {
    for (const name of Object.keys(localStorage))
      if (name.startsWith(prefix)) localStorage.removeItem(name);
  }
  return (
    <Context.Provider
      value={{ settings, save, clear, prefix, reportError: setError }}
    >
      {error && (
        <p role="alert" className="global-notice notice error">
          {error}
        </p>
      )}
      {children}
    </Context.Provider>
  );
}

export function useTextDraft(id: string) {
  const { prefix, settings, reportError } = usePreferences();
  const key = prefix + id;
  const [text, setText] = useState(() => {
    try {
      return settings.saveDrafts ? (localStorage.getItem(key) ?? "") : "";
    } catch {
      return "";
    }
  });
  function persist(value: string) {
    if (!settings.saveDrafts) return;
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      reportError(
        "Draft storage is unavailable. Keep this tab open to retain your message.",
      );
    }
  }
  // A successful submission can navigate away before React runs another effect.
  function update(value: string) {
    setText(value);
    persist(value);
  }
  useEffect(() => {
    persist(text);
  }, [key, settings.saveDrafts]);
  return [text, update] as const;
}

export function useCompletionAlerts(sessions: Session[]) {
  const { settings } = usePreferences();
  const last = useRef<Session[]>([]);
  useEffect(() => {
    const previous = last.current;
    last.current = sessions;
    if (
      !settings.alerts ||
      !("Notification" in window) ||
      Notification.permission !== "granted"
    )
      return;
    for (const session of sessions) {
      const before = previous.find((s) => s.id === session.id)?.last_run_status;
      const status = session.last_run_status;
      if (
        !before ||
        !["queued", "running"].includes(before) ||
        !status ||
        ["queued", "running"].includes(status)
      )
        continue;
      try {
        new Notification(
          "Zuse Code · " +
            (status === "waiting_for_user"
              ? "Needs input"
              : status.replaceAll("_", " ")),
          { body: session.title, tag: session.id },
        );
      } catch {
        /* Some mobile browsers only support service worker notifications. */
      }
    }
  }, [sessions, settings.alerts]);
}
