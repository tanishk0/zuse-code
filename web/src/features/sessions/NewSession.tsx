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
  created: (session: Session, instruction: string, images: string[]) => void;
}) {
  const form = useNewSession(user, created);
  return (
    <main className="home">
      <div className="home-inner">
        <header className="home-heading">
          <svg
            className="zuse-bot"
            viewBox="0 0 128 76"
            aria-hidden="true"
            fill="currentColor"
          >
            <ellipse cx="64" cy="70" rx="29" ry="3" fill="#000" opacity=".3" />
            <path
              fill="#e6cb99"
              d="M20 20q1 7 7 8-6 1-7 8-1-7-7-8 6-1 7-8M104 8q1 5 5 6-4 1-5 6-1-5-5-6 4-1 5-6"
            />
            <g transform="rotate(-6 64 38)">
              <path d="M62 20V9h4v11M39 32h-4q-4 0-4 5v7q0 5 4 5h4m50 0h4q4 0 4-5v-7q0-5-4-5h-4" />
              <circle cx="64" cy="8" r="4" />
              <rect x="38" y="17" width="52" height="43" rx="14" />
              <rect
                x="43"
                y="23"
                width="42"
                height="31"
                rx="10"
                fill="#172724"
              />
              <g className="bot-eyes">
                <rect x="53" y="32" width="5" height="10" rx="2.5" />
                <rect x="70" y="32" width="5" height="10" rx="2.5" />
              </g>
              <path
                d="M61 44q3 4 6 0"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                fill="none"
              />
            </g>
          </svg>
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
