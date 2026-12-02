// PROTOTYPE tooling: a floating bar that flips between the variants of a UI
// prototype through the `?variant=` search param. Renders only in dev builds.

import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";

/** The variant `?variant=` names, or the first of `keys` when it names none. */
export function usePrototypeVariant(keys: readonly string[]): string {
  const [params] = useSearchParams();
  const asked = params.get("variant")?.toUpperCase();
  return asked && keys.includes(asked) ? asked : (keys[0] ?? "");
}

export function PrototypeSwitcher({
  variants,
  current,
}: {
  variants: readonly { key: string; name: string }[];
  current: string;
}) {
  const [params, setParams] = useSearchParams();
  const index = Math.max(
    0,
    variants.findIndex((variant) => variant.key === current),
  );

  const go = (step: number) => {
    const next = variants[(index + step + variants.length) % variants.length];
    if (!next) return;
    const updated = new URLSearchParams(params);
    updated.set("variant", next.key);
    setParams(updated, { replace: true });
  };

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      if (event.key === "ArrowLeft") go(-1);
      if (event.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!import.meta.env.DEV) return null;
  const variant = variants[index];
  return (
    <div className="fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-1 rounded-full bg-foreground py-1 pr-1 pl-1 text-background shadow-25">
      <button
        type="button"
        aria-label="Previous variant"
        onClick={() => go(-1)}
        className="flex size-8 items-center justify-center rounded-full hover:bg-background/15"
      >
        <ChevronLeft className="size-4" />
      </button>
      <span className="px-2 text-ui whitespace-nowrap">
        {variant?.key} — {variant?.name}
      </span>
      <button
        type="button"
        aria-label="Next variant"
        onClick={() => go(1)}
        className="flex size-8 items-center justify-center rounded-full hover:bg-background/15"
      >
        <ChevronRight className="size-4" />
      </button>
    </div>
  );
}
