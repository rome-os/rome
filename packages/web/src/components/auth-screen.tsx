import type { ReactNode } from "react";
import { Spinner } from "@rome-os/ui/spinner";
import { LanguageSwitcher } from "@/components/language-switcher";
import { RomeLogo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The frame of the pre-auth pages (/login, /connect, /join): one card on the
 * page background holding the Rome mark, a large left-aligned title, an
 * optional description, and the page's actions; the language picker sits at
 * the foot of the page. The card groups the mark, title and actions into one
 * object, so the screen reads as a single step. No shadow: a resting surface
 * carries none (DESIGN.md, State Shadow Rule).
 */
export function AuthScreen({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <main className="flex min-h-dvh flex-col bg-background px-4 pb-safe pt-safe">
      <div className="flex flex-1 items-center justify-center py-12">
        <div className="w-full max-w-[26rem] rounded-12 border border-border bg-surface p-6 sm:p-8">
          <RomeLogo cutoutFace className="h-8 w-8 text-foreground" aria-hidden />
          <h1 className="mt-6 text-display [text-wrap:balance] text-foreground">{title}</h1>
          {description ? (
            <p className="mt-2 text-ui [text-wrap:pretty] text-muted-foreground">{description}</p>
          ) : null}
          {children ? <div className="mt-6 flex flex-col">{children}</div> : null}
        </div>
      </div>
      <div className="flex justify-center pb-4">
        <LanguageSwitcher />
      </div>
    </main>
  );
}

/**
 * A full-width action that starts a redirect. While `busy`, a spinner leads
 * the label and further clicks are ignored; the button stays in its own
 * colour (aria-disabled, not `disabled`), because a faded primary reads as
 * broken rather than working.
 */
export function AuthActionButton({
  busy,
  busyLabel,
  onClick,
  variant = "default",
  className,
  children,
}: {
  busy: boolean;
  busyLabel: string;
  onClick: () => void;
  variant?: "default" | "outline";
  className?: string;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      size="md"
      variant={variant}
      className={cn("w-full touch-target", className)}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={() => {
        if (!busy) onClick();
      }}
    >
      {busy ? (
        <>
          <Spinner data-icon="inline-start" label={busyLabel} />
          <span aria-hidden>{busyLabel}</span>
        </>
      ) : (
        children
      )}
    </Button>
  );
}

/** A sign-in failure: one line under the action it belongs to. */
export function AuthError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mt-3 break-words text-ui [text-wrap:pretty] text-destructive-fg">
      {children}
    </p>
  );
}
