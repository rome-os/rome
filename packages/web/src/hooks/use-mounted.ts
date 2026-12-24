import { useEffect, useRef, type RefObject } from "react";

/** Whether the caller is still on screen, for code that resumes after an await. */
export function useMounted(): RefObject<boolean> {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
