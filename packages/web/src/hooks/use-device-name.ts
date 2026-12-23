import { useQuery } from "@tanstack/react-query";
import { deviceListSchema } from "@rome/api-types/devices";
import { fetchJson } from "@/lib/fetch-json";

/** The name of one of the guardian's devices. Empty until the devices are read,
 * and the id when the device is not among them or they can't be read. */
export function useDeviceName(deviceId: string): string {
  const { data, isPending } = useQuery({
    // Under the Devices page's key, so a rename or removal there reads it again.
    queryKey: ["node-devices", "list"],
    retry: false,
    queryFn: async ({ signal }) =>
      deviceListSchema.parse(
        // The error is never shown: the id stands in for the name.
        await fetchJson<unknown>("/api/devices/list", { signal, fallback: "Devices unavailable" }),
      ),
  });
  if (isPending) return "";
  return data?.devices.find(({ id }) => id === deviceId)?.name ?? deviceId;
}
