import { useId, useRef, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon";

type Action = {
  label: string;
  icon: IconName;
  run: () => void;
  danger?: boolean;
  disabled?: boolean;
};

export function Menu({
  label,
  children,
  actions,
  className = "icon-button",
  disabled,
  align = "left",
}: {
  label: string;
  children: ReactNode;
  actions: Action[];
  className?: string;
  disabled?: boolean;
  align?: "left" | "right";
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  function position() {
    const node = panel.current!,
      rect = trigger.current!.getBoundingClientRect();
    const x = align === "left" ? rect.left : rect.right - node.offsetWidth;
    const below = rect.bottom + 5;
    const y =
      below + node.offsetHeight < innerHeight
        ? below
        : rect.top - node.offsetHeight - 5;
    node.style.left =
      Math.max(8, Math.min(x, innerWidth - node.offsetWidth - 8)) + "px";
    node.style.top = Math.max(8, y) + "px";
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-label={label}
        title={label}
        disabled={disabled}
        className={className}
        popoverTarget={id}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            e.currentTarget.click();
          }
        }}
        onClick={(e) => {
          e.preventDefault();
          const node = panel.current!;
          if (node.matches(":popover-open")) return node.hidePopover();
          node.showPopover();
          position();
          node
            .querySelector<HTMLButtonElement>("button:enabled")
            ?.focus({ preventScroll: true });
        }}
      >
        {children}
      </button>
      <div
        className="action-menu"
        ref={panel}
        popover="auto"
        id={id}
        role="group"
        aria-label={label}
        onBlur={(e) => {
          if (
            e.relatedTarget &&
            !e.currentTarget.contains(e.relatedTarget) &&
            e.relatedTarget !== trigger.current
          )
            e.currentTarget.hidePopover();
        }}
        onKeyDown={(e) => {
          const options = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button:enabled",
            ),
          );
          const index = options.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            options[
              (index + options.length + (e.key === "ArrowDown" ? 1 : -1)) %
                options.length
            ]?.focus();
          }
          if (e.key === "Escape") {
            e.stopPropagation();
            e.preventDefault();
            e.currentTarget.hidePopover();
            trigger.current?.focus();
          }
        }}
      >
        {actions.map((action) => (
          <button
            type="button"
            key={action.label}
            className={action.danger ? "destructive" : ""}
            disabled={action.disabled}
            onClick={() => {
              panel.current?.hidePopover();
              trigger.current?.focus({ preventScroll: true });
              action.run();
            }}
          >
            <Icon name={action.icon} />
            {action.label}
          </button>
        ))}
      </div>
    </>
  );
}
