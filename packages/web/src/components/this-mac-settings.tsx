import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Bell, Mic, MousePointerClick, TextCursor } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { SettingsGroup } from "@/components/settings-group";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  DesktopMacPermissionsBridge,
  MacPermissionId,
  MacPermissions,
} from "@/lib/electron-shell";

const rows = [
  { id: "notifications", Icon: Bell },
  { id: "microphone", Icon: Mic },
  { id: "shareSelection", Icon: TextCursor },
  { id: "computerUse", Icon: MousePointerClick },
] as const;

export function ThisMacSettings({ bridge }: { bridge: DesktopMacPermissionsBridge }) {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const [permissions, setPermissions] = useState<MacPermissions>();
  const [busy, setBusy] = useState<MacPermissionId>();
  const [error, setError] = useState<"loadFailed" | "actionFailed">();

  useEffect(() => {
    let ignoreInitial = false;
    const off = bridge.onChange((next) => {
      ignoreInitial = true;
      setPermissions(next);
    });
    void bridge.getAll().then(
      (next) => {
        if (!ignoreInitial) setPermissions(next);
      },
      () => {
        if (!ignoreInitial) setError("loadFailed");
      },
    );
    return () => {
      ignoreInitial = true;
      off();
    };
  }, [bridge]);

  async function run(id: MacPermissionId, openSettings: boolean) {
    setBusy(id);
    setError(undefined);
    try {
      if (openSettings) await bridge.openSystemSettings(id);
      else await bridge.request(id);
    } catch {
      setError("actionFailed");
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <SettingsGroup title={t("tabs.This Mac")}>
      <p className="mb-2 text-ui text-muted-foreground">{t("thisMac.description")}</p>
      <FormRows aria-busy={!permissions && !error}>
        {/* A Mac that cannot run Computer Use, such as macOS 13, has no row for it. */}
        {rows
          .filter(({ id }) => id !== "computerUse" || permissions?.computerUseAvailable !== false)
          .map(({ id, Icon }) => {
            const deviceDisabled =
              id === "computerUse" && permissions?.computerUseDeviceEnabled === false;
            const state = deviceDisabled
              ? "off"
              : id === "notifications" && permissions
                ? permissions.notificationsPreference && permissions.notificationsRequested
                  ? "on"
                  : "off"
                : permissions?.[id];
            const regrant = !deviceDisabled && state === "denied" && id === "computerUse";
            const openSettings =
              !deviceDisabled &&
              ((state === "denied" && !regrant) || (id === "notifications" && state === "on"));
            const action = deviceDisabled
              ? "openDevices"
              : state === "off"
                ? "turnOn"
                : regrant
                  ? "regrant"
                  : openSettings
                    ? "openSettings"
                    : null;
            return (
              <FormRow key={id}>
                <FormRowIcon>
                  <Icon aria-hidden />
                </FormRowIcon>
                <FormRowHeading>
                  <FormRowLabel>{t(`thisMac.rows.${id}.title`)}</FormRowLabel>
                  <FormRowDescription>{t(`thisMac.rows.${id}.description`)}</FormRowDescription>
                </FormRowHeading>
                {(state === "on" || state === "waiting" || state === "denied" || action) && (
                  <FormRowControl className="flex flex-col items-end gap-1 text-right">
                    {state === "on" && <Badge variant="success">{t("thisMac.on")}</Badge>}
                    {regrant && <Badge variant="warning">{t("thisMac.needsRegrant")}</Badge>}
                    {(state === "waiting" ||
                      (openSettings && state === "denied") ||
                      deviceDisabled) && (
                      <span
                        className="whitespace-nowrap text-aux text-muted-foreground"
                        role="status"
                      >
                        {t(
                          deviceDisabled
                            ? "thisMac.deviceDisabled"
                            : state === "waiting"
                              ? "thisMac.waiting"
                              : "thisMac.denied",
                        )}
                      </span>
                    )}
                    {action && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!busy}
                        onClick={() => {
                          if (deviceDisabled) navigate("/settings/devices");
                          else void run(id, openSettings);
                        }}
                      >
                        {t(`thisMac.${action}`)}
                      </Button>
                    )}
                  </FormRowControl>
                )}
              </FormRow>
            );
          })}
      </FormRows>
      {error && (
        <p className="text-aux text-destructive" role="alert">
          {t(`thisMac.${error}`)}
        </p>
      )}
    </SettingsGroup>
  );
}
