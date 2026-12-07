import { Brand } from "../../components/Brand";
import { Icon } from "../../components/Icon";
import type { useAuth } from "./hooks/useAuth";

export function LoginPage({ auth }: { auth: ReturnType<typeof useAuth> }) {
  const {
    user,
    mode,
    loginError,
    credential,
    setCredential,
    authBusy,
    checkAuth,
    signIn,
  } = auth;
  if (user === undefined)
    return (
      <div className="login-page">
        <Brand />
        <p className="muted">Opening your workspace…</p>
      </div>
    );
  return (
    <div className="login-page">
      <div className="login-content">
        <Brand />
        <div className="eyebrow">YOUR CLOUD CODING WORKSPACE</div>
        <h1>
          From an idea
          <br />
          to a pull request.
        </h1>
        <p className="muted">
          An isolated workspace for your code.
          <br />
          An agent that keeps working with you.
        </p>
        {mode === "github" ? (
          <a className="primary button" href="/auth/github/login">
            <Icon name="github" />
            Continue with GitHub
          </a>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              signIn();
            }}
          >
            <label>
              Development access token
              <input
                type="password"
                autoComplete="off"
                value={credential}
                onChange={(e) => setCredential(e.target.value)}
                required
                minLength={32}
                placeholder="Paste your local ZUSE_API_TOKEN"
              />
            </label>
            <button className="primary full" disabled={authBusy}>
              {authBusy ? "Connecting…" : "Open local workspace"}
            </button>
            <p className="hint">
              Development mode · this tab only.
              <br />
              GitHub sign-in is available when the App is configured.
            </p>
          </form>
        )}
        {loginError && (
          <p className="notice error" role="alert">
            {loginError}
          </p>
        )}
        <button
          className="text-button muted small"
          onClick={() => {
            void checkAuth();
          }}
          disabled={authBusy}
        >
          Retry connection
        </button>
      </div>
      <span className="login-footer">ZUSE CODE · OPEN SOURCE</span>
    </div>
  );
}
