import { Icon } from "../../../components/Icon";
import type { NewSessionForm } from "../hooks/useNewSession";

export function RepositoryFields({
  form,
  development,
}: {
  form: NewSessionForm;
  development: boolean;
}) {
  const {
    installation,
    setInstallation,
    installations,
    isPublic,
    publicRepo,
    setPublicRepo,
    repo,
    setRepo,
    repos,
    branches,
    branch,
    setBranch,
    workspaces,
    workspace,
    setWorkspace,
    busy,
    loadingRepos,
    loadingBranches,
    name,
    loadBranches,
  } = form;

  return (
    <fieldset className="source-fields" disabled={busy}>
      <legend className="sr-only">Workspace source</legend>
      {development ? (
        <label className="source-control">
          <span className="sr-only">Workspace</span>
          <Icon name="folder" size={18} />
          <select
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
            required
          >
            <option value="" disabled>
              Select workspace
            </option>
            {workspaces.map((w) => (
              <option key={w.id}>{w.id}</option>
            ))}
          </select>
          <Icon name="chevron-down" size={18} />
        </label>
      ) : (
        <>
          <div className="connection-row">
            <label className="connection-select">
              <span className="sr-only">GitHub connection</span>
              <select
                value={installation}
                onChange={(e) => setInstallation(e.target.value)}
              >
                <option value="">Public repository</option>
                {installations.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.account}
                  </option>
                ))}
              </select>
            </label>
            <a className="connect-link" href="/github/connect">
              <Icon name="plus" size={14} />
              Connect GitHub
            </a>
          </div>
          <div className="repository-row">
            <label className="source-control grow">
              <span className="sr-only">Repository</span>
              <Icon name="code" size={18} />
              {isPublic ? (
                <input
                  value={publicRepo}
                  onChange={(e) => setPublicRepo(e.target.value)}
                  placeholder="owner/repository or GitHub URL"
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              ) : (
                <select
                  value={repo}
                  onChange={(e) => setRepo(e.target.value)}
                  required
                  disabled={loadingRepos}
                >
                  <option value="">
                    {loadingRepos
                      ? "Finding repositories…"
                      : "GitHub repository"}
                  </option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.fullName}>
                      {r.fullName}
                      {r.private ? " · private" : ""}
                    </option>
                  ))}
                </select>
              )}
              {!isPublic && <Icon name="chevron-down" size={18} />}
            </label>
            {name && (
              <button
                className="icon-button load-branches"
                title="Refresh branches"
                aria-label={
                  loadingBranches ? "Loading branches" : "Load branches"
                }
                aria-busy={loadingBranches}
                type="button"
                disabled={!name || loadingBranches || loadingRepos}
                onClick={() => {
                  void loadBranches();
                }}
              >
                <Icon name="refresh" size={15} />
              </button>
            )}
          </div>
          <label className="source-control">
            <span className="sr-only">Branch</span>
            <Icon name="branch" size={18} />
            <select
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              required
              disabled={!branches.length}
            >
              <option value="">
                {loadingBranches ? "Finding branches…" : "Select branch"}
              </option>
              {branches.map((b) => (
                <option key={b.name}>{b.name}</option>
              ))}
            </select>
            <Icon name="chevron-down" size={18} />
          </label>
          {branch && (
            <div className="repository-row">
              {form.issues.length > 0 && (
                <label className="source-control grow">
                  <span className="sr-only">GitHub issue</span>
                  <Icon name="github" size={19} />
                  <select
                    value={form.issue?.number ?? ""}
                    onChange={(e) =>
                      form.setIssue(
                        form.issues.find(
                          (i) => i.number === Number(e.target.value),
                        ),
                      )
                    }
                  >
                    <option value="">No linked issue</option>
                    {form.issues.map((i) => (
                      <option key={i.number} value={i.number}>
                        #{i.number} {i.title}
                      </option>
                    ))}
                  </select>
                  <Icon name="chevron-down" size={18} />
                </label>
              )}
              {form.nextPage ? (
                <button
                  type="button"
                  className="quiet"
                  disabled={form.loadingIssues}
                  onClick={() => void form.loadIssues()}
                >
                  {form.loadingIssues
                    ? "Loading issues…"
                    : form.nextPage === 1
                      ? "Choose GitHub issue"
                      : "More issues"}
                </button>
              ) : (
                !form.issues.length && (
                  <span className="muted small">No open issues</span>
                )
              )}
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
