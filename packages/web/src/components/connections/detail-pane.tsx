import { type ReactNode, useEffect, useRef } from "react";
import { useSettingsBack } from "@/hooks/use-settings-back";

/**
 * One service's page, or one account's, drilled into from the Connections list. It replaces the
 * list where they stood rather than opening over them, because Settings is
 * already a dialog and a second one would stack on it. A non-modal dialog to
 * assistive tech: Escape and the back button Settings shows both return to the grids.
 */
export function DetailPane({
  label,
  onClose,
  backLabel,
  mark,
  detail,
  action,
  children,
}: {
  label: string;
  onClose: () => void;
  /** Where `onClose` leads, when that is not the Connections list. */
  backLabel?: string;
  mark: ReactNode;
  /** Under the name: what Rome does with the service, or how it stands. */
  detail?: ReactNode;
  /** Beside the name, or below it where the pane is narrow. */
  action?: ReactNode;
  children: ReactNode;
}) {
  // The card that opened this has just been hidden, which would drop focus.
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => pane.current?.focus(), []);
  useSettingsBack(onClose, backLabel);

  return (
    <div
      ref={pane}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      className="flex w-full max-w-2xl flex-col gap-5 outline-none"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
          {mark}
          <div className="flex min-h-9 min-w-0 flex-1 flex-col justify-center gap-1">
            <h2 className="text-section text-foreground wrap-anywhere">{label}</h2>
            {detail}
          </div>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}
