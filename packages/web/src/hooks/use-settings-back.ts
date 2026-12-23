import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";

/** One way back out of a view drilled into in Settings. */
export interface SettingsBackStep {
  /** The name of the view it returns to. */
  label: string;
  go: () => void;
}

/**
 * Registers the back steps of the views drilled into in Settings. There are none
 * at a section's top.
 */
export const SettingsBackContext = createContext<Dispatch<
  SetStateAction<SettingsBackStep[]>
> | null>(null);

/**
 * While the caller is mounted inside Settings, Settings shows a back button named
 * `label` in place of the section's title, and Escape goes back instead of
 * closing Settings, wherever focus is. Outside Settings it does nothing. When
 * several callers are mounted, the latest to register wins, and unmounting one
 * leaves the others registered.
 */
export function useSettingsBack(label: string, back: () => void): void {
  const setSteps = useContext(SettingsBackContext);
  const latest = useRef(back);
  latest.current = back;
  // Before paint, so the section's title never flashes above a drilled-in view.
  useLayoutEffect(() => {
    if (!setSteps) return;
    const step = { label, go: () => latest.current() };
    setSteps((steps) => [...steps, step]);
    return () => setSteps((steps) => steps.filter((entry) => entry !== step));
  }, [setSteps, label]);
}
