import { useState, type CSSProperties, type ReactNode } from "react";

const initialWidth = 48;

export function ReviewSplit({
  children,
  review,
}: {
  children: ReactNode;
  review: ReactNode;
}) {
  const [width, setWidth] = useState(initialWidth);
  const resize = (value: number) => setWidth(Math.max(35, Math.min(65, value)));

  return (
    <div
      className={review ? "session-layout reviewing" : "session-layout"}
      style={{ "--chat-width": width + "%" } as CSSProperties}
    >
      {children}
      {review && (
        <div
          className="review-divider"
          role="separator"
          aria-label="Resize chat and review"
          aria-orientation="vertical"
          aria-valuemin={35}
          aria-valuemax={65}
          aria-valuenow={Math.round(width)}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button === 0)
              event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const bar = event.currentTarget;
            if (!bar.hasPointerCapture(event.pointerId)) return;
            const bounds = bar.parentElement!.getBoundingClientRect();
            resize(((event.clientX - bounds.left) / bounds.width) * 100);
          }}
          onDoubleClick={() => resize(initialWidth)}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") resize(width - 2);
            else if (event.key === "ArrowRight") resize(width + 2);
            else if (event.key === "Home") resize(35);
            else if (event.key === "End") resize(65);
            else return;
            event.preventDefault();
          }}
        />
      )}
      {review}
    </div>
  );
}
