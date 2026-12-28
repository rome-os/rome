import { useQuery } from "@tanstack/react-query";
import { devicesStatusSchema, lastDevicesSchema } from "@rome/api-types/devices";
import { useTranslation } from "react-i18next";
import { fetchJson } from "@/lib/fetch-json";

/**
 * The linked devices and the service's connection, read every 15 seconds. A read waits until the
 * devices say whether they are online, so until the first one ends `devices` are those of the
 * server's last read. Undefined while there are none to show. With `enabled` false nothing is
 * read, and `devices` are the ones read before.
 */
export function useDevicesQuery({ enabled = true }: { enabled?: boolean } = {}) {
  const { t } = useTranslation("settings");
  const query = useQuery({
    queryKey: ["node-devices"],
    enabled,
    refetchInterval: 15_000,
    retry: false,
    queryFn: async ({ signal }) =>
      devicesStatusSchema.parse(
        await fetchJson<unknown>("/api/devices", { signal, fallback: t("devices.loadFailed") }),
      ),
  });
  const last = useQuery({
    queryKey: ["node-devices", "last"],
    enabled: enabled && query.isPending,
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
