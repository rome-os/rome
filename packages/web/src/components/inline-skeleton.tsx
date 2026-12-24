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

/** A placeholder in the shape of `children`, the words expected there, so it
 *  wraps onto as many lines as they will. */
export function TextSkeleton({ children }: { children: string }) {
  return (
    <span
      aria-hidden
      data-slot="skeleton"
      className="animate-pulse rounded-4 bg-muted box-decoration-clone text-transparent select-none"
    >
      {children}
    </span>
  );
}
