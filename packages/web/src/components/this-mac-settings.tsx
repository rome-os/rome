import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Bell, Mic, MousePointerClick, TerminalSquare, TextCursor } from "lucide-react";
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
  const [busy, setBusy] = useState<MacPermissionId | "allowAnyCaller">();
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

  async function run(id: MacPermissionId | "allowAnyCaller", change: () => Promise<void>) {
    setBusy(id);
    setError(undefined);
    try {
      await change();
    } catch {
      setError("actionFailed");
    } finally {
      setBusy(undefined);
    }
  }

  // The helper decides who may use Computer Use. A caller other than the Rome
  // app needs Allow any caller, which the helper confirms with Touch ID or the
  // login password (docs/design/computer-use.md).
  const setAllowAnyCaller = bridge.setAllowAnyCaller?.bind(bridge);
  const allowAnyCaller =
    permissions?.computerUseDeviceEnabled &&
    typeof permissions.computerUseAllowAnyCaller === "boolean"
      ? permissions.computerUseAllowAnyCaller
      : undefined;
  const setComputerUse = bridge.setComputerUse?.bind(bridge);

  return (
    <SettingsGroup title={t("tabs.This Mac")}>
      <p className="mb-2 text-ui text-muted-foreground">{t("thisMac.description")}</p>
      <FormRows aria-busy={!permissions && !error}>
        {rows.map(({ id, Icon }) => {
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
          // A switch that is on with a permission missing still turns off here.
          const turnOff =
            id === "computerUse" &&
            !deviceDisabled &&
            !!setComputerUse &&
            permissions?.computerUseSwitch === true &&
            !regrant &&
            !openSettings;
          const action = deviceDisabled
            ? "openDevices"
            : state === "off"
              ? "turnOn"
              : regrant
                ? "regrant"
                : openSettings
                  ? "openSettings"
                  : turnOff
                    ? "turnOff"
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
                        else if (action === "turnOff" && setComputerUse)
                          void run(id, () => setComputerUse(false));
                        else
                          void run(id, () =>
                            openSettings ? bridge.openSystemSettings(id) : bridge.request(id),
                          );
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
        {setAllowAnyCaller && allowAnyCaller !== undefined && (
          <FormRow>
            <FormRowIcon>
              <TerminalSquare aria-hidden />
            </FormRowIcon>
            <FormRowHeading>
              <FormRowLabel>{t("thisMac.rows.allowAnyCaller.title")}</FormRowLabel>
              <FormRowDescription>
                {t("thisMac.rows.allowAnyCaller.description")}
              </FormRowDescription>
            </FormRowHeading>
            <FormRowControl className="flex flex-col items-end gap-1 text-right">
              {allowAnyCaller && <Badge variant="warning">{t("thisMac.on")}</Badge>}
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy}
                onClick={() => void run("allowAnyCaller", () => setAllowAnyCaller(!allowAnyCaller))}
              >
                {t(allowAnyCaller ? "thisMac.turnOff" : "thisMac.turnOn")}
              </Button>
            </FormRowControl>
          </FormRow>
        )}
      </FormRows>
      {error && (
        <p className="text-aux text-destructive" role="alert">
          {t(`thisMac.${error}`)}
        </p>
      )}
    </SettingsGroup>
  );
}
