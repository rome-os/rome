import { cn } from "@/lib/utils";

/** A placeholder for words inside a line of text. The kit's Skeleton is a div,
 *  which a paragraph cannot hold. */
export function InlineSkeleton({ className }: { className?: string }) {
  return (
    <span
      data-slot="skeleton"
      className={cn("inline-block animate-pulse rounded-8 bg-muted align-middle", className)}
    />
  );
}
