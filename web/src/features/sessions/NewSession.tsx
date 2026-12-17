import type { Session, User } from "../../types";
import { Brand } from "../../components/Brand";
import { RepositoryFields } from "./components/RepositoryFields";
import { TaskComposer } from "./components/TaskComposer";
import { useNewSession } from "./hooks/useNewSession";

export function NewSession({
  user,
  source,
  created,
}: {
  user: User;
  source?: Session;
  created: (session: Session, instruction: string, images: string[]) => void;
}) {
  const form = useNewSession(user, created, source);
  return (
    <main className="home">
      <div className="home-inner">
        <header className="home-heading">
          <Brand iconOnly />
          <h1>What are we building?</h1>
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
      </div>
    </main>
  );
}
