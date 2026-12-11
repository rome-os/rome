import { Section, SectionActions, SectionHeader, SectionTitle } from "@rome-os/ui/page";
import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface SettingsGroupProps extends Omit<ComponentProps<typeof Section>, "title"> {
  /** Group heading, on the same left edge as the rows below it. */
  title: ReactNode;
  /** Optional id for the heading when a caller links `aria-labelledby` explicitly. */
  titleId?: string;
  /** Controls at the right end of the heading's line. On a narrow screen they
   *  wrap below it, stay on the right, and long text in them wraps. */
  actions?: ReactNode;
}

/**
 * A titled group of settings rows or cards.
 *
 * The group has no surface of its own: the heading, in the `text-section`
 * role, sits 4px (`gap-1`) above rows that share its left edge.
 */
export function SettingsGroup({
  title,
  titleId,
  actions,
  className,
  children,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  ...props
}: SettingsGroupProps) {
  const generatedId = useId();
  const headingId = titleId ?? generatedId;

  return (
    <Section
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? ariaLabelledBy : (ariaLabelledBy ?? headingId)}
      className={cn("gap-1", className)}
      {...props}
    >
      <SectionHeader className={actions ? "items-center" : undefined}>
        <SectionTitle id={headingId} className="text-section text-foreground">
          {title}
        </SectionTitle>
        {actions ? (
          <SectionActions className="ml-auto min-w-0 shrink justify-end">{actions}</SectionActions>
        ) : null}
      </SectionHeader>
      {children}
    </Section>
  );
}

/**
 * Explanatory note below a settings group, on the same left edge as its
 * heading and rows.
 */
export function SettingsGroupFooter({ className, ...props }: ComponentProps<"p">) {
  return (
    <p
      data-slot="settings-group-footer"
      className={cn("pt-1 text-aux [text-wrap-style:pretty] text-muted-foreground", className)}
      {...props}
    />
  );
}
