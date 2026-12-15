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
import { ButtonGroup, ButtonGroupText } from "@/components/ui/button-group";
import { useConciergeName } from "@/hooks/use-concierge";
import {
  type DesktopQuickStartShortcut,
  type DesktopQuickStartShortcutBridge,
  type DesktopShareShortcut,
  type DesktopShareShortcutBridge,
  desktopPointChatShortcut,
  desktopQuickStartShortcut,
  desktopShareShortcutBridge,
} from "@/lib/electron-shell";

/** A key the Mac app holds, as it last told the page; null until it answers or where it has none. */
function useDesktopShortcut(
  bridge: DesktopQuickStartShortcutBridge | null,
): [DesktopQuickStartShortcut | null, (shortcut: DesktopQuickStartShortcut) => void] {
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
    // The key also changes while the app records.
    const off = bridge.onChange((value) => {
      if (!cancelled) setShortcut(value);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [bridge]);
  return [shortcut, setShortcut];
}

/**
 * The Mac app's shortcuts, under General. Only the Mac app has them, and it
 * keeps them for the computer, so a browser shows nothing here.
 */
export function ShortcutsGroup() {
  const { t } = useTranslation("settings");
  const name = useConciergeName();
  const [bridge] = useState(desktopQuickStartShortcut);
  const [shortcut, setShortcut] = useDesktopShortcut(bridge);
  const [pointBridge] = useState(desktopPointChatShortcut);
  const [point, setPoint] = useDesktopShortcut(pointBridge);
  const [shareBridge] = useState(desktopShareShortcutBridge);
  const [share, setShare] = useState<DesktopShareShortcut | null>(null);

  useEffect(() => {
    if (!shareBridge) return;
    let cancelled = false;
    shareBridge
      .get()
      .then((value) => {
        if (!cancelled) setShare(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [shareBridge]);

  const quickStart = bridge && shortcut;
  const pointChat = pointBridge && point;
  const shareOn = shareBridge && share;
  if (!quickStart && !pointChat && !shareOn) return null;
  return (
    <SettingsGroup title={t("shortcuts.title")}>
      <FormRows>
        {quickStart ? (
          <ShortcutKeyRow
            shortcut={shortcut}
            onChange={setShortcut}
            bridge={bridge}
            copy={{
              title: t("shortcuts.quickStart.title"),
              description: t("shortcuts.quickStart.description", { name }),
              change: t("shortcuts.quickStart.change"),
              turnOff: t("shortcuts.quickStart.turnOff"),
            }}
          />
        ) : null}
        {pointChat ? (
          <ShortcutKeyRow
            shortcut={point}
            onChange={setPoint}
            bridge={pointBridge}
            copy={{
              title: t("shortcuts.pointChat.title"),
              description: t("shortcuts.pointChat.description", { name }),
              change: t("shortcuts.pointChat.change"),
              turnOff: t("shortcuts.pointChat.turnOff"),
            }}
          />
        ) : null}
        {shareOn ? (
          <ShareShortcutRow share={share} onStopped={() => setShare(null)} bridge={shareBridge} />
        ) : null}
      </FormRows>
    </SettingsGroup>
  );
}

/**
 * The share shortcut, shown while it is on: its key opens an app with the
 * text selected in any app. The key is chosen from an app's menu, and ✕ here
 * turns it off whichever Rome's app it opens.
 */
function ShareShortcutRow({
  share,
  onStopped,
  bridge,
}: {
  share: DesktopShareShortcut;
  onStopped: () => void;
  bridge: DesktopShareShortcutBridge;
}) {
  const { t } = useTranslation("settings");
  return (
    <FormRow>
      <FormRowIcon>
        <Keyboard />
      </FormRowIcon>
      <FormRowHeading>
        <FormRowLabel>{t("shortcuts.share.title")}</FormRowLabel>
        <FormRowDescription>
          {t("shortcuts.share.description", { app: share.app })}
        </FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        <ButtonGroup>
          <ButtonGroupText>{share.shortcut}</ButtonGroupText>
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={t("shortcuts.share.turnOff")}
            title={t("shortcuts.share.turnOff")}
            onClick={() => {
              bridge
                .stop()
                .then(onStopped)
                .catch(() => {});
            }}
          >
            <X />
          </Button>
        </ButtonGroup>
      </FormRowControl>
    </FormRow>
  );
}

/**
 * A key the user can change, such as the quick start key, which opens a box
 * for a message to Rome from any app. Pressing the key's button has the Mac
 * app record a new one. The app takes the keys itself, so this page sees none
 * of them: Esc ends recording, Delete turns the key off, and a key it can't
 * use comes back as the problem while it goes on recording. ✕ on the key
 * turns it off.
 */
function ShortcutKeyRow({
  shortcut,
  onChange,
  bridge,
  copy,
}: {
  shortcut: DesktopQuickStartShortcut;
  onChange: (shortcut: DesktopQuickStartShortcut) => void;
  bridge: DesktopQuickStartShortcutBridge;
  copy: { title: string; description: string; change: string; turnOff: string };
}) {
  const { t } = useTranslation("settings");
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
        <FormRowLabel htmlFor={`${uid}-key`}>{copy.title}</FormRowLabel>
        <FormRowDescription
          role={message ? "alert" : undefined}
          className={message ? "text-destructive" : undefined}
        >
          {message ?? copy.description}
        </FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        <ButtonGroup>
          <Button
            id={`${uid}-key`}
            size="sm"
            variant="outline"
            aria-label={recording ? t("shortcuts.quickStart.recording") : copy.change}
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
              aria-label={copy.turnOff}
              title={copy.turnOff}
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
