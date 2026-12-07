import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, developmentToken } from "../../../lib/api";
import type { User } from "../../../types";

export function useAuth() {
  const [user, setUser] = useState<User | null>(),
    [mode, setMode] = useState("github"),
    [loginError, setLoginError] = useState("");
  const [credential, setCredential] = useState(""),
    [authBusy, setAuthBusy] = useState(false);
  const authAttempt = useRef(0);
  const authController = useRef<AbortController | undefined>(undefined);
  const checkAuth = useCallback(
    async (showInvalid = false, background = false) => {
      const attempt = ++authAttempt.current;
      authController.current?.abort();
      const controller = new AbortController();
      authController.current = controller;
      if (!background) {
        setAuthBusy(true);
        setLoginError("");
      }
      try {
        const config = await api<{ mode: string }>(
          "/auth/config",
          "GET",
          undefined,
          controller.signal,
        );
        if (attempt !== authAttempt.current) return;
        setMode(config.mode);
        // Development bearer credentials must never override an existing GitHub session cookie.
        if (config.mode === "github") developmentToken("");
        const identity = await api<User>(
          "/auth/me",
          "GET",
          undefined,
          controller.signal,
        );
        if (attempt !== authAttempt.current) return;
        setUser((previous) =>
          previous?.id === identity.id ? previous : identity,
        );
        setLoginError("");
      } catch (e) {
        if (controller.signal.aborted || attempt !== authAttempt.current)
          return;
        if (e instanceof ApiError && e.status === 401) {
          setUser(null);
        } else
          setUser((previous) => (previous === undefined ? null : previous));
        if (showInvalid || !(e instanceof ApiError && e.status === 401))
          setLoginError((e as Error).message);
      } finally {
        if (attempt === authAttempt.current) setAuthBusy(false);
      }
    },
    [],
  );
  useEffect(() => {
    void checkAuth();
    const unauthorized = () => {
      ++authAttempt.current;
      authController.current?.abort();
      setAuthBusy(false);
      setUser(null);

      setLoginError(
        "Your sign-in expired. Sign in again to reopen your saved sessions.",
      );
    };
    window.addEventListener("zuse:unauthorized", unauthorized);
    const returned = () => {
      if (document.visibilityState === "visible") void checkAuth(false, true);
    };
    window.addEventListener("focus", returned);
    window.addEventListener("pageshow", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      ++authAttempt.current;
      authController.current?.abort();
      window.removeEventListener("zuse:unauthorized", unauthorized);
      window.removeEventListener("focus", returned);
      window.removeEventListener("pageshow", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [checkAuth]);
  useEffect(() => {
    if (user !== null || mode !== "github") return;
    // Cookie changes have no browser event: notice a completed sign-in in another tab without a manual refresh.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void checkAuth(false, true);
    }, 3000);
    return () => clearInterval(timer);
  }, [user, mode, checkAuth]);

  async function signOut() {
    if (!user?.development) await api("/auth/logout", "POST");
    ++authAttempt.current;
    authController.current?.abort();
    developmentToken("");
    setUser(null);
  }
  function signIn() {
    developmentToken(credential.trim());
    void checkAuth(true).then(() => setCredential(""));
  }
  return {
    user,
    mode,
    loginError,
    credential,
    setCredential,
    authBusy,
    checkAuth,
    signIn,
    signOut,
  };
}
