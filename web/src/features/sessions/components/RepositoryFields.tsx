import { Icon } from "../../../components/Icon";
import { StableLabel } from "../../../components/StableLabel";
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
    setBranches,
    workspaces,
    workspace,
    setWorkspace,
    busy,
    discovering,
    name,
    loadBranches,
  } = form;

  function resetBranches() {
    setBranches([]);
    setBranch("");
  }

  return (
    <fieldset className="source-fields" disabled={busy}>
      <legend className="sr-only">Workspace source</legend>
      {development ? (
        <label className="source-control">
          <span className="sr-only">Workspace</span>
          <Icon name="folder" size={22} />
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
              <Icon name="github" size={23} />
              {isPublic ? (
                <input
                  value={publicRepo}
                  onChange={(e) => {
                    setPublicRepo(e.target.value);
                    resetBranches();
                  }}
                  placeholder="owner/repository or GitHub URL"
                  autoCapitalize="none"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              ) : (
                <select
                  value={repo}
                  onChange={(e) => {
                    setRepo(e.target.value);
                    resetBranches();
                  }}
                  required
                  disabled={discovering}
                >
                  <option value="">
                    {discovering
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
            <button
              className="quiet load-branches"
              aria-label={discovering ? "Loading branches" : "Load branches"}
              aria-busy={discovering}
              type="button"
              disabled={!name || discovering}
              onClick={() => {
                void loadBranches();
              }}
            >
              <Icon name="refresh" size={15} />
              <StableLabel
                idle="Load branches"
                busy="Loading…"
                loading={discovering}
              />
            </button>
          </div>
          <label className="source-control">
            <span className="sr-only">Branch</span>
            <Icon name="branch" size={22} />
            <select
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              required
              disabled={!branches.length}
            >
              <option value="">Select branch</option>
              {branches.map((b) => (
                <option key={b.name}>{b.name}</option>
              ))}
            </select>
            <Icon name="chevron-down" size={18} />
          </label>
        </>
      )}
    </fieldset>
  );
}
