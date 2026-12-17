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
 * nothing else. Only the mark, the title, buttons and one-line links centre;
 * a paragraph, a form or an error starts at the column's left edge, because a
 * centred line that wraps makes the reader hunt for where each line begins.
 */
export function AuthScreen({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col bg-app-canvas pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pb-safe pt-safe">
      <div className="flex flex-1 items-center justify-center py-12">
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

/** A sign-in failure: one line under the action it belongs to. */
export function AuthError({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="mt-3 self-stretch break-words text-left text-ui [text-wrap:pretty] text-destructive-fg"
    >
      {children}
    </p>
  );
}
