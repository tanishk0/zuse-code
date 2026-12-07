import { Icon } from "../../../components/Icon";
import type { Question } from "../../../types";

export function QuestionForm({
  question,
  answer,
  setAnswer,
  busy,
  onSubmit,
}: {
  question: Question;
  answer: string;
  setAnswer: (value: string) => void;
  busy: boolean;
  onSubmit: () => void;
}) {
  return (
    <form
      className="question"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className="eyebrow">INPUT NEEDED</div>
      <p>{question.question}</p>
      <div className="question-options">
        {question.options.map((option) => (
          <button
            className={`quiet ${answer === option ? "selected" : ""}`}
            key={option}
            type="button"
            onClick={() => setAnswer(option)}
          >
            {option}
          </button>
        ))}
      </div>
      <div className="row">
        <input
          aria-label="Answer the agent"
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          maxLength={8000}
          placeholder="Choose an option or write an answer…"
          required
        />
        <button className="primary" disabled={busy || !answer.trim()}>
          Continue
          <Icon name="arrow" />
        </button>
      </div>
    </form>
  );
}
