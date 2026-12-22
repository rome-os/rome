import type { ReactNode } from "react";
import { FormRow, FormRowControl, FormRowHeading } from "@rome-os/ui/layout-form";
import { Skeleton } from "@/components/ui/skeleton";

/** One settings row while its content loads, at a loaded row's height. */
export function FormRowSkeleton({
  description = false,
  control = <Skeleton className="h-[var(--control-h-sm)] w-16" />,
}: {
  /** Draws the line under the label. */
  description?: boolean;
  control?: ReactNode;
}) {
  return (
    <FormRow aria-hidden>
      <FormRowHeading>
        <Skeleton className="h-4 w-28" />
        {description ? <Skeleton className="h-3 w-48 max-w-full" /> : null}
      </FormRowHeading>
      <FormRowControl>{control}</FormRowControl>
    </FormRow>
  );
}
