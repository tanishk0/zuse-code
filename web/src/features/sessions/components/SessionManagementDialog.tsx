import { useState } from "react";
import { Modal } from "../../../components/Modal";
import { api } from "../../../lib/api";
import type { Session } from "../../../types";

export interface SessionManagement {
  session: Session;
  action: "rename" | "delete";
}

export function SessionManagementDialog({
  manage,
  close,
  saved,
  deleted,
}: {
  manage: SessionManagement;
  close: () => void;
  saved: () => void;
  deleted: (id: string) => void;
}) {
  const [title, setTitle] = useState(manage.session.title);
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState("");
  return (
    <Modal
      title={manage.action === "rename" ? "Rename session" : "Delete session?"}
      close={() => {
        if (!manageBusy) close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setManageBusy(true);
          setManageError("");
          void (async () => {
            try {
              await api(
                `/sessions/${manage.session.id}`,
                manage.action === "rename" ? "PATCH" : "DELETE",
                manage.action === "rename"
                  ? { title: title.trim() }
                  : undefined,
              );
              if (manage.action === "delete") deleted(manage.session.id);
              close();
              saved();
            } catch (e) {
              setManageError((e as Error).message);
            } finally {
              setManageBusy(false);
            }
          })();
        }}
      >
        {manageError && (
          <p className="notice error" role="alert">
            {manageError}
          </p>
        )}
        {manage.action === "rename" ? (
          <label>
            Session title
            <input
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
          </label>
        ) : (
          <p>
            Delete “{manage.session.title}” and its saved workspace? This cannot
            be undone.
          </p>
        )}
        <div className="row end">
          <button
            type="button"
            className="quiet"
            disabled={manageBusy}
            onClick={() => close()}
          >
            Cancel
          </button>
          <button
            className={manage.action === "delete" ? "danger" : "primary"}
            disabled={
              manageBusy || (manage.action === "rename" && !title.trim())
            }
          >
            {manageBusy
              ? "Saving…"
              : manage.action === "rename"
                ? "Save name"
                : "Delete session"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
