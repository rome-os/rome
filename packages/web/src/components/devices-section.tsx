import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { devicesStatusSchema, lastDevicesSchema } from "@rome/api-types/devices";
import { NODE_CONSOLE_PATH } from "@rome/api-types/node-console";
import { NodeDeviceCard, NodeDevices, type NodeNavigation } from "@rome-os/node-ui";
import { Measure } from "@rome-os/ui/page";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { DeviceConnectionCards, LinkDeviceMenu } from "@/components/device-connection-cards";
import { SettingsGroup } from "@/components/settings-group";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { useDeviceManage } from "@/hooks/use-device-manage";
import { useThisDevice } from "@/hooks/use-this-device";
import { StatusIndicator } from "@/lib/connection-status";
import { fetchJson } from "@/lib/fetch-json";

export function nodeConsoleUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${NODE_CONSOLE_PATH}`;
}

/** `/settings/devices`, a device's page under it, and `?command=` for one command there. */
export function deviceHref(deviceId: string | null, commandId?: number): string {
  if (deviceId === null) return "/settings/devices";
  const path = `/settings/devices/${encodeURIComponent(deviceId)}`;
  return commandId === undefined ? path : `${path}?command=${commandId}`;
}

/**
 * The linked devices and the service's connection, read every 15 seconds. A read waits until the
 * devices say whether they are online, so until the first one ends `devices` are those of the
 * server's last read. Undefined while there are none to show.
 */
export function useDevicesQuery() {
  const { t } = useTranslation("settings");
  const query = useQuery({
    queryKey: ["node-devices"],
    refetchInterval: 15_000,
    retry: false,
    queryFn: async ({ signal }) =>
      devicesStatusSchema.parse(
        await fetchJson<unknown>("/api/devices", { signal, fallback: t("devices.loadFailed") }),
      ),
  });
  const last = useQuery({
    queryKey: ["node-devices", "last"],
    enabled: query.isPending,
    // Only for the first draw: a later visit reads it anew.
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) =>
      lastDevicesSchema.parse(
        await fetchJson<unknown>("/api/devices/last", {
          signal,
          fallback: t("devices.loadFailed"),
        }),
      ),
  });
  // An empty last list may only mean that none was read, so it does not say there are no devices.
  const lastDevices = last.data?.devices.length ? last.data.devices : undefined;
  return { ...query, devices: query.data?.devices ?? (query.isPending ? lastDevices : undefined) };
}

export function DevicesSection() {
  const { t, i18n } = useTranslation("settings");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const navigation = useMemo<NodeNavigation>(
    () => ({ href: deviceHref, navigate: (href) => navigate(href) }),
    [navigate],
  );
  const start = useMutation({
    retry: false,
    mutationFn: () =>
      fetchJson<void>("/api/devices/start", {
        method: "POST",
        fallback: t("devices.startFailed"),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["node-devices"] }),
  });
  const query = useDevicesQuery();
  // A failed poll keeps the last answer, so the page changes only when the service does.
  const data = query.data;
  const connection = data?.connection ?? "unavailable";
  const unavailable = data
    ? ["unavailable", "incompatible", "not_configured", "not_running"].includes(connection)
    : query.isError;
  const devices = query.devices ?? [];
  const thisDevice = useThisDevice(() => void query.refetch());
  const manage = useDeviceManage();

  const loading = !query.devices || thisDevice === undefined;
  const listed =
    devices.length +
    Number(
      !!thisDevice && !devices.some(({ id }) => id.toLowerCase() === thisDevice.id.toLowerCase()),
    );
  const loadingCount = useRememberedCount("devices", loading ? undefined : listed, 2);

  // While there are no devices to show yet, the page shows placeholder cards.
  if (!unavailable)
    return (
      <NodeDevices
        url={nodeConsoleUrl()}
        devices={devices}
        navigation={navigation}
        locale={i18n.language}
        thisDevice={thisDevice ?? undefined}
        manage={manage}
        setup={{
          action: <LinkDeviceMenu />,
          empty: <DeviceConnectionCards />,
        }}
        // The order is set when the cards first draw, so they wait to learn which is this computer.
        loading={loading}
        loadingCount={loadingCount}
      />
    );

  // Without a working device service there is no activity to show, so the tab explains how to
  // bring the service back and how to link a device.
  return (
    <Measure className="space-y-6">
      {/* The Mac app's computer works without Rome's device service. */}
      {thisDevice && (
        <NodeDeviceCard
          device={
            devices.find((device) => device.id === thisDevice.id) ?? {
              id: thisDevice.id,
              name: thisDevice.name,
              platform: thisDevice.platform,
            }
          }
          thisDevice={thisDevice}
          locale={i18n.language}
        />
      )}
      <SettingsGroup title={t("devices.connectionLabel")} titleId="device-connection-title">
        <Card>
          <CardContent>
            <StatusIndicator
              status={{
                label: t(`devices.connection.${connection}`),
                tone: connection === "incompatible" ? "attention" : "muted",
              }}
            />
            <p
              role={connection === "unavailable" ? "alert" : undefined}
              className="mt-4 text-ui text-muted-foreground"
            >
              {t(
                `devices.help.${connection as "unavailable" | "incompatible" | "not_configured" | "not_running"}`,
              )}
            </p>
            {connection === "not_running" && (
              <div className="mt-4">
                <Button size="sm" disabled={start.isPending} onClick={() => start.mutate()}>
                  {t(start.isPending ? "devices.starting" : "devices.start")}
                </Button>
              </div>
            )}
            {start.isError && (
              <p role="alert" className="mt-4 text-ui text-destructive-fg">
                {start.error.message === "not_configured"
                  ? t("devices.help.not_configured")
                  : start.error.message === "incompatible"
                    ? t("devices.help.incompatible")
                    : t("devices.startFailed")}
              </p>
            )}
          </CardContent>
        </Card>
      </SettingsGroup>
      <DeviceConnectionCards />
    </Measure>
  );
}
