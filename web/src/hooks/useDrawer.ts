import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  advanceSpring,
  projectMomentum,
  rubberband,
  type SpringState,
} from "../lib/motion";
import { useMediaQuery } from "./useMediaQuery";

interface Gesture {
  pointer: number;
  x: number;
  y: number;
  position: number;
  width: number;
  engaged: boolean;
  target: number;
  samples: { x: number; time: number }[];
}

export function useDrawer(
  open: boolean,
  onOpenChange: (open: boolean) => void,
) {
  const mobile = useMediaQuery("(max-width: 640px)");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const panel = useRef<HTMLElement>(null);
  const scrim = useRef<HTMLButtonElement>(null);
  const state = useRef<SpringState>({ position: 0, velocity: 0 });
  const target = useRef(0);
  const frame = useRef(0);
  const gesture = useRef<Gesture | null>(null);
  const [present, setPresent] = useState(open);

  const paint = useCallback(() => {
    if (panel.current)
      panel.current.style.transform = `translateX(${(state.current.position - 1) * 100}%)`;
    if (scrim.current)
      scrim.current.style.opacity = String(
        Math.max(0, Math.min(1, state.current.position)),
      );
  }, []);

  const settle = useCallback(
    (destination: number) => {
      cancelAnimationFrame(frame.current);
      target.current = destination;
      if (destination === 1) setPresent(true);
      if (
        reducedMotion ||
        document.documentElement.dataset.input === "keyboard" ||
        (state.current.position === destination && state.current.velocity === 0)
      ) {
        state.current = { position: destination, velocity: 0 };
        paint();
        setPresent(destination === 1);
        return;
      }
      let previous = performance.now();
      const tick = (now: number) => {
        state.current = advanceSpring(
          state.current,
          target.current,
          (now - previous) / 1000,
          target.current === 1 ? 0.28 : 0.22,
        );
        previous = now;
        const atRest =
          Math.abs(state.current.position - target.current) < 0.0005 &&
          Math.abs(state.current.velocity) < 0.005;
        if (atRest) state.current = { position: target.current, velocity: 0 };
        paint();
        if (atRest) setPresent(target.current === 1);
        else frame.current = requestAnimationFrame(tick);
      };
      frame.current = requestAnimationFrame(tick);
    },
    [paint, reducedMotion],
  );

  useLayoutEffect(() => {
    gesture.current = null;
    if (mobile) settle(open ? 1 : 0);
    else {
      cancelAnimationFrame(frame.current);
      state.current = { position: 0, velocity: 0 };
      panel.current?.style.removeProperty("transform");
      setPresent(false);
    }
    return () => cancelAnimationFrame(frame.current);
  }, [open, mobile, settle, paint]);

  // Keep keyboard navigation inside the modal drawer, restore focus on dismiss,
  // and leave native dialogs (usage / rename) in charge of their own focus.
  useEffect(() => {
    if (!mobile || !present) return;
    const previous = document.activeElement as HTMLElement | null;
    panel.current
      ?.querySelector<HTMLButtonElement>("[data-drawer-close]")
      ?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
      }
      if (event.key !== "Tab") return;
      const controls = Array.from(
        panel.current?.querySelectorAll<HTMLElement>(
          "a[href], button:not(:disabled), input, select, textarea, [tabindex='0']",
        ) ?? [],
      ).filter((element) => element.getClientRects().length > 0);
      const first = controls[0],
        last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", keydown);
      if (
        window.matchMedia("(max-width: 640px)").matches &&
        !document.querySelector("dialog[open]")
      )
        previous?.focus();
    };
  }, [mobile, present, onOpenChange]);

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!mobile || gesture.current || !event.isPrimary || event.button !== 0)
      return;
    cancelAnimationFrame(frame.current);
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      position: state.current.position,
      width: panel.current?.getBoundingClientRect().width || 272,
      engaged: false,
      target: target.current,
      samples: [{ x: event.clientX, time: event.timeStamp }],
    };
  }

  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    const dx = event.clientX - drag.x,
      dy = event.clientY - drag.y;
    if (!drag.engaged) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        gesture.current = null;
        settle(drag.target);
        return;
      }
      if (Math.abs(dx) < 8) return;
      drag.engaged = true;
    }
    drag.samples.push({ x: event.clientX, time: event.timeStamp });
    drag.samples = drag.samples.filter(
      (sample) => sample.time >= event.timeStamp - 100,
    );
    const first = drag.samples[0]!;
    state.current = {
      position: rubberband(drag.position + dx / drag.width),
      velocity:
        (((event.clientX - first.x) /
          Math.max(1, event.timeStamp - first.time)) *
          1000) /
        drag.width,
    };
    paint();
  }

  function release(
    event: ReactPointerEvent<HTMLDivElement>,
    cancelled = false,
  ) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (!drag.engaged || cancelled) {
      state.current.velocity = 0;
      settle(drag.target);
      return;
    }
    if (event.timeStamp - drag.samples.at(-1)!.time > 100)
      state.current.velocity = 0;
    const nextOpen =
      state.current.position + projectMomentum(state.current.velocity) >= 0.5;
    settle(nextOpen ? 1 : 0);
    onOpenChange(nextOpen);
  }

  return {
    panel,
    scrim,
    mobile,
    present,
    progress: state.current.position,
    dragHandlers: {
      onPointerDown: pointerDown,
      onPointerMove: pointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => release(event),
      onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) =>
        release(event, true),
      onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) =>
        release(event, true),
    },
  };
}
