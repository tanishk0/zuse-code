import { AttachButton, ImagePreviews } from "./ChatImages";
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
    draft,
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
    <div className="composer home-composer">
      <ImagePreviews draft={draft} disabled={busy} />
      <textarea
        onPaste={draft.onPaste}
        aria-label="Task instruction"
        placeholder={
          form.issue
            ? "Add optional instructions for this issue…"
            : "Describe what you want to do…"
        }
        rows={4}
        maxLength={32000}
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        disabled={busy}
      />
      <div className="task-footer">
        <AttachButton draft={draft} disabled={busy} />
        <label className="model-control">
          <span className="sr-only">Model</span>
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
          <Icon name="chevron-down" size={14} />
        </label>
        <button
          className="primary start-task"
          aria-label={
            busy
              ? "Preparing workspace…"
              : form.issue
                ? "Fix with Zuse"
                : "Start session"
          }
          aria-busy={busy}
          disabled={
            busy ||
            draft.reading ||
            !model ||
            (development ? !workspace : !branch)
          }
          type="submit"
        >
          <StableLabel
            idle={form.issue ? "Fix with Zuse" : "Start"}
            busy="Starting…"
            loading={busy}
          />
          <Icon name="arrow-right" size={17} />
        </button>
      </div>
    </div>
  );
}
