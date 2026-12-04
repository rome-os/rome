import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Keyboard } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsGroup } from "@/components/settings-group";
import { Button } from "@/components/ui/button";
import { useConciergeName } from "@/hooks/use-concierge";
import {
  type DesktopKeyPress,
  type DesktopQuickStartChange,
  type DesktopQuickStartShortcut,
  desktopQuickStartShortcut,
} from "@/lib/electron-shell";

/** Keys that only modify another: a press of one alone is not a shortcut yet. */
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);

/**
 * The Mac app's shortcuts, under General. Only the Mac app has them, and it
 * keeps them for the computer, so a browser shows nothing here.
 */
export function ShortcutsGroup() {
  const { t } = useTranslation("settings");
  const bridge = desktopQuickStartShortcut();
  const [shortcut, setShortcut] = useState<DesktopQuickStartShortcut | null>(null);

  useEffect(() => {
    let cancelled = false;
    bridge
      ?.get()
      .then((value) => {
        if (!cancelled) setShortcut(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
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
 * Pressing the key's button records a new one. Esc or clicking away keeps the
 * old key, and a key the Mac app can't use is refused with the reason.
 */
function QuickStartRow({
  shortcut,
  onChange,
  bridge,
}: {
  shortcut: DesktopQuickStartShortcut;
  onChange: (shortcut: DesktopQuickStartShortcut) => void;
  bridge: NonNullable<ReturnType<typeof desktopQuickStartShortcut>>;
}) {
  const { t } = useTranslation("settings");
  const name = useConciergeName();
  const uid = useId();
  const [recording, setRecording] = useState(false);
  const [refused, setRefused] = useState<DesktopQuickStartChange["refused"]>(null);
  const recordingRef = useRef(false);

  const record = (next: boolean) => {
    recordingRef.current = next;
    setRecording(next);
    bridge.record(next).catch(() => {});
  };

  // Leaving Settings mid-recording gives the old key back.
  useEffect(
    () => () => {
      if (recordingRef.current) bridge.record(false).catch(() => {});
    },
    [bridge],
  );

  const save = async (press: DesktopKeyPress | null) => {
    recordingRef.current = false;
    setRecording(false);
    try {
      const change = await bridge.set(press);
      onChange(change.shortcut);
      setRefused(change.refused);
    } catch {
      setRefused({ reason: "taken", label: "" });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      record(false);
      return;
    }
    if (MODIFIER_KEYS.has(event.key)) return;
    void save({
      code: event.code,
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
    });
  };

  const taken = shortcut.accelerator !== null && !shortcut.registered;
  const problem = refused
    ? refused.reason === "needs-modifier"
      ? t("shortcuts.quickStart.needsModifier")
      : refused.reason === "reserved"
        ? t("shortcuts.quickStart.reserved", { key: refused.label })
        : t("shortcuts.quickStart.taken", { key: refused.label })
    : taken
      ? t("shortcuts.quickStart.taken", { key: shortcut.label })
      : null;

  return (
    <FormRow>
      <FormRowIcon>
        <Keyboard />
      </FormRowIcon>
      <FormRowHeading>
        <FormRowLabel htmlFor={`${uid}-key`}>{t("shortcuts.quickStart.title")}</FormRowLabel>
        <FormRowDescription
          role={problem ? "alert" : undefined}
          className={problem ? "text-destructive" : undefined}
        >
          {problem ?? t("shortcuts.quickStart.description", { name })}
        </FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        {shortcut.accelerator && !recording ? (
          <Button size="sm" variant="ghost" onClick={() => void save(null)}>
            {t("shortcuts.quickStart.turnOff")}
          </Button>
        ) : null}
        <Button
          id={`${uid}-key`}
          size="sm"
          variant="outline"
          aria-label={
            recording ? t("shortcuts.quickStart.recording") : t("shortcuts.quickStart.change")
          }
          onClick={() => {
            setRefused(null);
            record(!recording);
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            if (recordingRef.current) record(false);
          }}
        >
          {recording
            ? t("shortcuts.quickStart.recording")
            : (shortcut.label ?? t("shortcuts.quickStart.off"))}
        </Button>
      </FormRowControl>
    </FormRow>
  );
}
