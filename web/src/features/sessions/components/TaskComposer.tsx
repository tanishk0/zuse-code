import { Icon } from "../../../components/Icon";
import { StableLabel } from "../../../components/StableLabel";
import type { NewSessionForm } from "../hooks/useNewSession";

export function TaskComposer({
  form,
  development,
}: {
  form: NewSessionForm;
  development: boolean;
}) {
  const {
    instruction,
    setInstruction,
    busy,
    models,
    model,
    setModel,
    workspace,
    branch,
  } = form;
  return (
    <>
      <div className="composer home-composer">
        <textarea
          aria-label="Task instruction"
          placeholder="Describe what you want to do…"
          rows={5}
          maxLength={32000}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          disabled={busy}
        />
      </div>
      <div className="task-footer">
        <label className="model-control">
          <span className="sr-only">Model</span>
          <Icon name="sparkles" size={15} />
          <select
            className="model-select"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={busy}
          >
            {!models.length && <option value="">Loading models…</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <button
          className="primary start-task"
          aria-label={busy ? "Preparing workspace…" : "Start session"}
          aria-busy={busy}
          disabled={busy || !model || (development ? !workspace : !branch)}
          type="submit"
        >
          <StableLabel idle="Start" busy="Starting…" loading={busy} />
          <Icon name="arrow-right" size={21} />
        </button>
      </div>
    </>
  );
}
