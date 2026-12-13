import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowIcon,
  FormRowLabel,
  FormRows,
} from "@rome-os/ui/layout-form";
import { Bell, Laptop, Mic, Monitor, TextCursor } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsGroup } from "@/components/settings-group";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { computerUseNeedsGrant } from "@/hooks/use-computer-use-grant";
import { useThisDevice } from "@/hooks/use-this-device";
import type {
  DesktopMacPermissionsBridge,
  MacPermissionId,
  MacPermissions,
} from "@/lib/electron-shell";

const rows = [
  { id: "notifications", Icon: Bell },
  { id: "microphone", Icon: Mic },
  { id: "shareSelection", Icon: TextCursor },
] as const;

export function ThisMacSettings({ bridge }: { bridge: DesktopMacPermissionsBridge }) {
  const { t } = useTranslation("settings");
  const { t: tc } = useTranslation("common");
  const device = useThisDevice();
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

  const deviceOn = !!device && device.state !== "disabled";
  // As in the account menu: with this Mac on, a missing macOS grant turns the switch into the way
  // to grant it, and Keep display on waits until the switch is on again.
  const needsGrant = deviceOn && computerUseNeedsGrant(permissions);

  function permissionRow({ id, Icon }: (typeof rows)[number]) {
    const state =
      id === "notifications" && permissions
        ? permissions.notificationsPreference && permissions.notificationsRequested
          ? "on"
          : "off"
        : permissions?.[id];
    const openSettings = state === "denied" || (id === "notifications" && state === "on");
    const action = state === "off" ? "turnOn" : openSettings ? "openSettings" : null;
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
            {(state === "waiting" || state === "denied") && (
              <span className="whitespace-nowrap text-aux text-muted-foreground" role="status">
                {t(state === "waiting" ? "thisMac.waiting" : "thisMac.denied")}
              </span>
            )}
            {action && (
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy}
                onClick={() => void run(id, openSettings)}
              >
                {t(`thisMac.${action}`)}
              </Button>
            )}
          </FormRowControl>
        )}
      </FormRow>
    );
  }

  const [notifications, ...otherPermissions] = rows;

  return (
    <SettingsGroup title={t("tabs.This Mac")}>
      <p className="mb-2 text-ui text-muted-foreground">{t("thisMac.description")}</p>
      <FormRows aria-busy={!permissions && !error}>
        {permissionRow(notifications)}
        {device && (
          <FormRow>
            <FormRowIcon>
              <Laptop aria-hidden />
            </FormRowIcon>
            <FormRowHeading>
              <FormRowLabel htmlFor={needsGrant ? undefined : "this-mac-device"}>
                {tc("thisComputer.label")}
              </FormRowLabel>
              <FormRowDescription>{t("thisMac.rows.device.description")}</FormRowDescription>
            </FormRowHeading>
            <FormRowControl>
              {needsGrant ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!busy}
                  onClick={() => void run("computerUse", false)}
                >
                  {tc("thisComputer.grantAccess")}
                </Button>
              ) : (
                <Switch
                  id="this-mac-device"
                  checked={deviceOn}
                  disabled={device.busy}
                  onCheckedChange={(on) => device.onEnabledChange(on)}
                />
              )}
            </FormRowControl>
          </FormRow>
        )}
        {/* An older app has no such choice. */}
        {deviceOn && !needsGrant && device.onKeepDisplayOnChange && (
          <FormRow>
            <FormRowIcon>
              <Monitor aria-hidden />
            </FormRowIcon>
            <FormRowHeading>
              <FormRowLabel htmlFor="this-mac-keep-display-on">
                {tc("thisComputer.keepDisplayOn")}
              </FormRowLabel>
              <FormRowDescription>{t("thisMac.rows.keepDisplayOn.description")}</FormRowDescription>
            </FormRowHeading>
            <FormRowControl>
              <Switch
                id="this-mac-keep-display-on"
                checked={device.keepDisplayOn === true}
                disabled={device.busy}
                onCheckedChange={(on) => device.onKeepDisplayOnChange?.(on)}
              />
            </FormRowControl>
          </FormRow>
        )}
        {otherPermissions.map(permissionRow)}
      </FormRows>
      {error && (
        <p className="text-aux text-destructive" role="alert">
          {t(`thisMac.${error}`)}
        </p>
      )}
    </SettingsGroup>
  );
}
