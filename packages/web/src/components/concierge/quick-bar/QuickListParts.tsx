import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Skeleton } from "@/components/ui/skeleton";

/** The one line a layer's list shows with nothing to list. */
export function QuickListNote({ children }: { children: ReactNode }) {
  return <p className="px-3 py-4 text-ui text-muted-foreground">{children}</p>;
}

export function QuickListSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3 px-3 py-4">
      {[0, 1, 2].map((row) => (
        <Skeleton key={row} className="h-8 w-full" />
      ))}
    </div>
  );
}

const FOOT =
  "touch-row flex h-10 shrink-0 cursor-pointer items-center justify-between border-t border-border-subtle px-3 text-ui text-muted-foreground outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-solid focus-visible:outline-ring/50";

/** The layer's way to the whole list. */
export function LayerFooter({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={FOOT}>
      {children}
      <ArrowRight aria-hidden className="size-3.5" />
    </button>
  );
}

/** The layer's way to another page. */
export function LayerLink({
  children,
  to,
  onClick,
}: {
  children: ReactNode;
  to: string;
  onClick: () => void;
}) {
  return (
    <Link to={to} onClick={onClick} className={FOOT}>
      {children}
      <ArrowRight aria-hidden className="size-3.5" />
    </Link>
  );
}
