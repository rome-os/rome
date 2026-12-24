// A device's report as the table keeps it. Concept:
// docs/rome-node.md#devices-in-rome.

import type { ComputerBytes } from "@rome-os/node-core";

export interface DeviceOperation {
  name: string;
  access: "read" | "write";
  description?: string;
  /** The JSON schema of its arguments. */
  input?: Record<string, unknown>;
  /** Argument objects that work as they are. */
  examples?: Record<string, unknown>[];
  bytes?: ComputerBytes;
}

export interface DeviceLabel {
  title: string;
  summary?: string;
}

export type Permission = "granted" | "denied" | "not_needed" | "unknown";

export interface StoredReport {
  device: { id: string; name?: string; platform?: string; originId?: string };
  needsUpdate?: boolean;
  connections: {
    capability: string;
    title: string;
    prefix: string;
    /** Absent when the device does not say. */
    personal?: boolean;
    operations: DeviceOperation[];
    /** With `live` false, it says why: `denied` for the device's system, `granted`
     *  or `not_needed` for the switch, and `unknown` when the device did not say. */
    permission: Permission;
    live: boolean;
    feeds?: string;
    summary?: string;
    icon?: string;
    labels?: Record<string, DeviceLabel>;
  }[];
}
