import type { ReactNode } from "react";
import { Spinner } from "@rome-os/ui/spinner";
import { LanguageSwitcher } from "@/components/language-switcher";
import { RomeLogo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The frame of the pre-auth pages (/login, /join, /connect, /onboard,
 * /callback): the Rome mark, one title, the page's actions in a narrow centred
 * column on the bright app canvas, and the language picker at the foot of the
 * page. No card: the page holds one action, so a box around it would frame
 * nothing else. An error sits next to what failed: under its field, at the
 * field's left edge, in a form; centred under the button of an action that
 * failed; and centred under the title when the whole page is the failure. A form's labels and fields start at the column's left edge.
 */
export function AuthScreen({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col bg-app-canvas px-4 pb-safe pt-safe">
      {/* Top-anchored, not centred: an error that appears adds height, and in a
          centred column that would move the title the reader is not looking at. */}
      <div className="flex flex-1 items-start justify-center pt-24 pb-12">
        <div className="flex w-full min-w-0 max-w-[320px] [overflow-wrap:anywhere] flex-col items-center text-center">
          <RomeLogo cutoutFace className="h-10 w-10 text-foreground" aria-hidden />
          <h1 className="mt-5 mb-8 text-display [text-wrap:balance] text-foreground">{title}</h1>
          {children}
        </div>
      </div>
      <div className="flex justify-center pb-4">
        <LanguageSwitcher className="[&_[role=combobox]]:min-h-[var(--control-h-lg)]" />
      </div>
    </main>
  );
}

/**
 * A full-width action for a form submission or redirect. While `busy`, a spinner leads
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
  onClick?: () => void;
  variant?: "default" | "outline";
  className?: string;
  children: ReactNode;
}) {
  return (
    <Button
      type={onClick ? "button" : "submit"}
      size="lg"
      variant={variant}
      className={cn("w-full touch-target", className)}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={(event) => {
        if (busy) event.preventDefault();
        else onClick?.();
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

/** A failure that is not about one field: one short line right under the
 *  button, centered like it. An error about a field goes under that field.
 *  Every sign-in error, here or in `FieldError`, uses the same size and red. */
export function AuthError({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="mt-2 self-stretch break-words text-center text-aux [text-wrap:pretty] text-destructive-fg"
    >
      {children}
    </p>
  );
}
