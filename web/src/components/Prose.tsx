import Markdown from "react-markdown";

export function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      <Markdown
        skipHtml
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
          img: ({ alt }) => (
            <span className="muted">[Image: {alt ?? "attachment"}]</span>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
