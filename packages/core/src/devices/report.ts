// A device's report as the table keeps it, and the state of each connection in
// it. Concept: docs/design/connections.md.

export interface DeviceOperation {
  name: string;
  access: "read" | "write";
  description?: string;
  /** The JSON schema of its arguments. */
  input?: Record<string, unknown>;
  /** Argument objects that work as they are. */
  examples?: Record<string, unknown>[];
}

export interface DeviceLabel {
  title: string;
  summary?: string;
}

export type Permission = "granted" | "denied" | "not_needed" | "unknown";

export interface StoredReport {
  device: { id: string; name?: string; platform?: string; originId?: string };
  connections: {
    capability: string;
    title: string;
    prefix: string;
    personal: boolean;
    operations: DeviceOperation[];
    permission: Permission;
    live: boolean;
    feeds?: string;
    summary?: string;
    icon?: string;
    labels?: Record<string, DeviceLabel>;
  }[];
}

/**
 * Whether Agents can reach a device connection live: `broken` when the
 * device's permission is denied, `off` when its Live access switch is off,
 * `working` otherwise. A permission the device cannot tell (Apple Health's
 * read access) counts as given. Offline is not broken: whether the device
 * answers shows only when an Agent asks it.
 */
export type DeviceConnectionState = "working" | "off" | "broken";

export function deviceConnectionState(row: {
  permission: string;
  live: boolean;
}): DeviceConnectionState {
  if (row.permission === "denied") return "broken";
  return row.live ? "working" : "off";
}

/** A device connection's id: `<deviceId>:<capability>`. */
export function deviceConnectionId(deviceId: string, capability: string): string {
  return `${deviceId}:${capability}`;
}
