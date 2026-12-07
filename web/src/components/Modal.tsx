import { useEffect, useId, useRef } from "react";
import { Icon } from "./Icon";

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const backdropPress = useRef(false);
  useEffect(() => {
    ref.current?.showModal();
    if (
      document.documentElement.dataset.input !== "pointer" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const animation = ref.current?.animate(
      [
        { opacity: 0, transform: "scale(0.98)" },
        { opacity: 1, transform: "scale(1)" },
      ],
      { duration: 160, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    );
    return () => animation?.cancel();
  }, []);
  function outside(clientX: number, clientY: number) {
    const bounds = ref.current!.getBoundingClientRect();
    return (
      clientX < bounds.left ||
      clientX > bounds.right ||
      clientY < bounds.top ||
      clientY > bounds.bottom
    );
  }
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onPointerDown={(event) => {
        backdropPress.current =
          event.target === ref.current && outside(event.clientX, event.clientY);
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (
          backdropPress.current &&
          event.target === ref.current &&
          outside(event.clientX, event.clientY)
        )
          close();
        backdropPress.current = false;
      }}
    >
      <div className="modal">
        <div className="row spread">
          <h2 id={titleId}>{title}</h2>
          <button
            className="icon-button"
            aria-label="Close dialog"
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
