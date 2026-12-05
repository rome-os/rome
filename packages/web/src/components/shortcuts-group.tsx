import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Keyboard, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsGroup } from "@/components/settings-group";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { useConciergeName } from "@/hooks/use-concierge";
import {
  type DesktopQuickStartShortcut,
  type DesktopQuickStartShortcutBridge,
  desktopQuickStartShortcut,
} from "@/lib/electron-shell";

/**
 * The Mac app's shortcuts, under General. Only the Mac app has them, and it
 * keeps them for the computer, so a browser shows nothing here.
 */
export function ShortcutsGroup() {
  const { t } = useTranslation("settings");
  const bridge = desktopQuickStartShortcut();
  const [shortcut, setShortcut] = useState<DesktopQuickStartShortcut | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge
      .get()
      .then((value) => {
        if (!cancelled) setShortcut(value);
      })
      .catch(() => {});
    // The key also changes from the tray, and while the app records.
    const off = bridge.onChange((value) => {
      if (!cancelled) setShortcut(value);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [bridge]);

  if (!bridge || !shortcut) return null;
  return (
    <SettingsGroup title={t("shortcuts.title")}>
      <FormRows>
        <QuickStartRow shortcut={shortcut} onChange={setShortcut} bridge={bridge} />
      </FormRows>
    </SettingsGroup>
  );
}

/**
 * The quick start key: it opens a box for a message to Rome from any app.
 * Pressing the key's button has the Mac app record a new one. The app takes
 * the keys itself, so this page sees none of them: Esc ends recording, Delete
 * turns the key off, and a key it can't use comes back as the problem while
 * it goes on recording. ✕ on the key turns it off.
 */
function QuickStartRow({
  shortcut,
  onChange,
  bridge,
}: {
  shortcut: DesktopQuickStartShortcut;
  onChange: (shortcut: DesktopQuickStartShortcut) => void;
  bridge: DesktopQuickStartShortcutBridge;
}) {
  const { t } = useTranslation("settings");
  const name = useConciergeName();
  const uid = useId();
  const { recording, problem } = shortcut;
  const recordingRef = useRef(recording);
  recordingRef.current = recording;

  // Leaving Settings mid-recording gives the old key back.
  useEffect(
    () => () => {
      if (recordingRef.current) bridge.record(false).catch(() => {});
    },
    [bridge],
  );

  const message = problem
    ? problem.reason === "invalid"
      ? t("shortcuts.quickStart.invalid")
      : problem.reason === "reserved"
        ? t("shortcuts.quickStart.reserved", { key: problem.label })
        : t("shortcuts.quickStart.taken", { key: problem.label })
    : null;

  return (
    <FormRow>
      <FormRowIcon>
        <Keyboard />
      </FormRowIcon>
      <FormRowHeading>
        <FormRowLabel htmlFor={`${uid}-key`}>{t("shortcuts.quickStart.title")}</FormRowLabel>
        <FormRowDescription
          role={message ? "alert" : undefined}
          className={message ? "text-destructive" : undefined}
        >
          {message ?? t("shortcuts.quickStart.description", { name })}
        </FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        <ButtonGroup>
          <Button
            id={`${uid}-key`}
            size="sm"
            variant="outline"
            aria-label={
              recording ? t("shortcuts.quickStart.recording") : t("shortcuts.quickStart.change")
            }
            aria-pressed={recording}
            onClick={() => {
              bridge
                .record(!recording)
                .then(onChange)
                .catch(() => {});
            }}
            onBlur={() => {
              if (recordingRef.current) bridge.record(false).catch(() => {});
            }}
          >
            {recording
              ? t("shortcuts.quickStart.recording")
              : (shortcut.label ?? t("shortcuts.quickStart.off"))}
          </Button>
          {shortcut.accelerator && !recording ? (
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t("shortcuts.quickStart.turnOff")}
              title={t("shortcuts.quickStart.turnOff")}
              onClick={() => {
                bridge
                  .turnOff()
                  .then(onChange)
                  .catch(() => {});
              }}
            >
              <X />
            </Button>
          ) : null}
        </ButtonGroup>
      </FormRowControl>
    </FormRow>
  );
}
