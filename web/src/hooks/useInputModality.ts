import { useEffect } from "react";

// Capture input before the control handles it, so keyboard commands never wait
// for pointer-oriented transitions. Changing modality does not rerender the app.
export function useInputModality() {
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.input = "keyboard";
    const keyboard = (event: KeyboardEvent) => {
      if (!["Shift", "Control", "Alt", "Meta"].includes(event.key))
        root.dataset.input = "keyboard";
    };
    const pointer = () => {
      root.dataset.input = "pointer";
    };
    document.addEventListener("keydown", keyboard, true);
    document.addEventListener("pointerdown", pointer, true);
    return () => {
      document.removeEventListener("keydown", keyboard, true);
      document.removeEventListener("pointerdown", pointer, true);
      delete root.dataset.input;
    };
  }, []);
}
