import type { ReactNode } from "react";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
} from "@rome-os/ui/layout-form";
import { Skeleton } from "@/components/ui/skeleton";
import { InlineSkeleton, TextSkeleton } from "@/components/inline-skeleton";

/** One settings row while its content loads, at a loaded row's height. */
export function FormRowSkeleton({
  label,
  description = false,
  control = <Skeleton className="h-[var(--control-h-sm)] w-16" />,
}: {
  /** The label expected there, which wraps as it will. */
  label?: string;
  /** Draws the line under the label, or the words expected there, which wrap as they will. */
  description?: boolean | string;
  control?: ReactNode;
}) {
  return (
    <FormRow aria-hidden>
      <FormRowHeading>
        {/* A line of text, so it is as tall as the label on touch too. */}
        <div className="text-ui">
          {label ? <TextSkeleton>{label}</TextSkeleton> : <InlineSkeleton className="h-4 w-28" />}
        </div>
        {typeof description === "string" ? (
          <FormRowDescription>
            <TextSkeleton>{description}</TextSkeleton>
          </FormRowDescription>
        ) : description ? (
          <Skeleton className="h-3 w-48 max-w-full" />
        ) : null}
      </FormRowHeading>
      <FormRowControl>{control}</FormRowControl>
    </FormRow>
  );
}
