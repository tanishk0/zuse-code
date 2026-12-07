import type { Session, User } from "../../types";
import { Icon } from "../../components/Icon";
import { RepositoryFields } from "./components/RepositoryFields";
import { TaskComposer } from "./components/TaskComposer";
import { useNewSession } from "./hooks/useNewSession";

export function NewSession({
  user,
  created,
}: {
  user: User;
  created: (session: Session, instruction: string) => void;
}) {
  const form = useNewSession(user, created);
  return (
    <main className="home">
      <div className="home-inner">
        <header className="home-heading">
          <div className="eyebrow">
            <span className="brand-dot" /> ZUSE CODE
          </div>
          <h1>
            What are we <span>building?</span>
          </h1>
        </header>
        <form
          className="new-task"
          onSubmit={(event) => {
            void form.submit(event);
          }}
        >
          <RepositoryFields form={form} development={!!user.development} />
          <TaskComposer form={form} development={!!user.development} />
          {form.error && (
            <p className="notice error" role="alert">
              {form.error}
            </p>
          )}
        </form>
        <p className="home-footnote">
          <Icon name="branch" size={14} />
          Your own workspace. Your changes, until you choose to share.
        </p>
      </div>
    </main>
  );
}
