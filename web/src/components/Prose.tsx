import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          table: ({ children }) => (
            <div
              className="markdown-table"
              role="region"
              aria-label="Scrollable table"
              tabIndex={0}
            >
              <table>{children}</table>
            </div>
          ),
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
