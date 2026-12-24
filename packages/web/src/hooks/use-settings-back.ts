import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";

/** Leaves a view drilled into in Settings. */
export interface SettingsBackStep {
  back: () => void;
  /** Where it leads, when that is not the section's top. */
  label?: string;
}

/**
 * Registers the back steps of the views drilled into in Settings. There are none
 * at a section's top.
 */
export const SettingsBackContext = createContext<Dispatch<
  SetStateAction<SettingsBackStep[]>
> | null>(null);

/**
 * While the caller is mounted inside Settings, Settings turns the section's title
 * into a button that calls `back`, named `label` when it leads elsewhere than
 * the section's top. Escape calls it too instead of closing
 * Settings, wherever focus is. Outside Settings it does nothing. When several
 * callers are mounted, the latest to register wins, and unmounting one leaves
 * the others registered.
 */
export function useSettingsBack(back: () => void, label?: string): void {
  const setSteps = useContext(SettingsBackContext);
  const latest = useRef(back);
  latest.current = back;
  // Before paint, so the section's title never flashes above a drilled-in view.
  useLayoutEffect(() => {
    if (!setSteps) return;
    const step = { back: () => latest.current(), label };
    setSteps((steps) => [...steps, step]);
    return () => setSteps((steps) => steps.filter((entry) => entry !== step));
  }, [setSteps, label]);
}
