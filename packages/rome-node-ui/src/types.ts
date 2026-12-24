export type NodeDeviceStatus = "connected" | "not_connected" | "unknown";

/** A device linked to the account, as the host reads it from Rome Cloud. */
export interface NodeDevice {
  id: string;
  name: string;
  /** `linux`, `darwin`, `win32`, or another platform name. Picks the icon. */
  platform?: string | null;
  status?: NodeDeviceStatus;
  /** When the device was last active, as an ISO time. Shown while it is not connected. */
  lastSeenAt?: string;
  /** Why the device runs nothing now, though it is connected. The one reason there is
   * today is an audit log it cannot write, so the card says that in the page's language. */
  problem?: string;
  /** Its Rome is too old for something Rome can do with such a device. */
  needsUpdate?: boolean;
}

/**
 * Links between the device pages. The host owns routing: `href` builds a URL it can serve, and
 * `navigate` follows one without a page load. A plain click calls `navigate`, and a modified
 * click or a middle click follows the link natively.
 */
export interface NodeNavigation {
  href(deviceId: string | null, commandId?: number): string;
  navigate(href: string): void;
}

/** This computer as a device, as the app that connects it reports it. */
export type NodeThisDeviceState = "connected" | "connecting" | "offline" | "disabled";

/** The computer the host page runs on, with the switch that lets the account's Rome use it. */
export interface NodeThisDevice {
  id: string;
  /** Shown until the account's devices list `id`. */
  name: string;
  /** `macos`, `linux`, `windows`, or another platform name. Picks the icon. */
  platform?: string | null;
  state: NodeThisDeviceState;
  /** True while a change the user asked for is applied. */
  busy?: boolean;
  /** The Rome Cloud page that removes this computer from the account. Its menu links there. */
  removeUrl?: string;
  /**
   * Opens this computer's audit log in the app's own local window. The app offers it only to
   * its own Rome; the log itself never reaches this page.
   */
  openAuditLog?: () => void;
  onEnabledChange(enabled: boolean): void;
  /**
   * The app's real Gateway connection, which stays up while `state` is `disabled`. Absent from an
   * app that predates the split, where `state` says it all.
   */
  connection?: "connected" | "connecting" | "offline";
  /** Whether Rome may run programs on this computer. Absent from an app that predates it. */
  computerUse?: boolean;
}

/** Why the host could not rename or remove a device. */
export type NodeDeviceManageError = "device_not_found" | "invalid_device_name" | "unavailable";

/**
 * Account-level changes to a device. The host sends them to Rome Cloud, resolves with null on
 * success, and then passes the changed devices back in.
 */
export interface NodeDeviceManage {
  rename(deviceId: string, name: string): Promise<NodeDeviceManageError | null>;
  /** Removes the device from the account. */
  remove(deviceId: string): Promise<NodeDeviceManageError | null>;
}
