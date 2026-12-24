import { z } from "zod";

/** The state of Rome's device service, or why it cannot be used. */
export const deviceServiceStateSchema = z.enum([
  "not_running",
  "not_configured",
  "unavailable",
  "incompatible",
  "stopped",
  "connecting",
  "online",
  "retrying",
  "revoked",
  "superseded",
]);
export type DeviceServiceState = z.infer<typeof deviceServiceStateSchema>;

/** Why the device service did not start (`POST /api/devices/start`). */
export type DeviceServiceStartError = "not_configured" | "incompatible" | "start_failed";

export const devicesStatusSchema = z.object({
  connection: deviceServiceStateSchema,
  devices: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      platform: z.string().nullable(),
      status: z.enum(["connected", "not_connected", "unknown"]),
      /** When the device last reached Rome or Rome Cloud. Absent when it never has. */
      lastSeenAt: z.iso.datetime().optional(),
      /** Why the device runs nothing now, though it is connected. */
      problem: z.string().optional(),
      /** Its Rome is too old for something Rome can do with such a device. */
      needsUpdate: z.boolean().optional(),
    }),
  ),
});
export type DevicesStatus = z.infer<typeof devicesStatusSchema>;

/** The devices as last read (`GET /api/devices/last`), so `status` may be old. Empty also
 * before the first read. */
export const lastDevicesSchema = devicesStatusSchema.pick({ devices: true });
export type LastDevices = z.infer<typeof lastDevicesSchema>;

/** The guardian's devices, without saying who is online. */
export const deviceListSchema = z.object({
  devices: z.array(z.object({ id: z.string(), name: z.string(), platform: z.string().nullable() })),
});
export type DeviceList = z.infer<typeof deviceListSchema>;

/** A device that the chat folder picker lists (`GET /api/chat/locations`). */
export type FolderDevice = DeviceList["devices"][number] & {
  /** Rome cannot list its folders until the Rome on it is updated. */
  needsUpdate?: true;
};

/** One folder on a device, as `fs.list` reports it. */
export const deviceFilesResponseSchema = z.object({
  /** Real path, symlinks resolved. */
  path: z.string(),
  /** Null at the filesystem root. */
  parent: z.string().nullable(),
  entries: z.array(
    z.object({
      name: z.string(),
      type: z.enum(["dir", "file", "symlink", "other"]),
      /**
       * The name starts with a dot. Set only when the request asked for hidden
       * entries (`includeHidden=1`); without it they are left out.
       */
      hidden: z.boolean().optional(),
    }),
  ),
  /** The folder holds more entries than the device sent. */
  truncated: z.boolean(),
});
export type DeviceFilesResponse = z.infer<typeof deviceFilesResponseSchema>;

/**
 * Why a device folder could not be listed. `offline` and `upgrade_required`
 * describe the device; the rest describe the path.
 */
export type DeviceFilesErrorCode =
  | "offline"
  | "upgrade_required"
  | "not_found"
  | "not_a_directory"
  | "permission_denied"
  | "unavailable";

/** The body of a new device folder (`POST /api/devices/:deviceId/folders`). */
export const deviceFolderCreateSchema = z.object({
  /** The folder the new one goes in, as `fs.list` reported its path. */
  parent: z.string().min(1),
  /** One path segment: no separator, not `.` or `..`. */
  name: z.string().min(1).max(255),
});
export type DeviceFolderCreate = z.infer<typeof deviceFolderCreateSchema>;

/** The folder a device just created, its real path. */
export const deviceFolderCreatedSchema = z.object({ path: z.string() });
export type DeviceFolderCreated = z.infer<typeof deviceFolderCreatedSchema>;

/**
 * Why a device folder could not be created. `already_exists` and
 * `invalid_name` describe the name; the rest are as for listing.
 */
export type DeviceFolderCreateErrorCode = DeviceFilesErrorCode | "already_exists" | "invalid_name";

/** The body of a device rename (`PATCH /api/devices/:deviceId`). Rome Cloud
 * checks the name: 1 to 80 characters, with no control characters. */
export const deviceRenameSchema = z.object({
  name: z.string().describe("The device's new name, 1 to 80 characters."),
});

/** Why renaming or removing a device failed. */
export type DeviceManageErrorCode = "device_not_found" | "invalid_device_name" | "unavailable";

/**
 * The folder a chat works in on a rome-node device. The name and platform are
 * a snapshot taken when the chat was created.
 */
export const deviceFolderSchema = z.object({
  deviceId: z.string().min(1),
  deviceName: z.string(),
  platform: z.string().nullable(),
  path: z.string().min(1),
});
export type DeviceFolder = z.infer<typeof deviceFolderSchema>;

/**
 * The rules file Rome read whole from a device folder's root when the chat
 * was created: AGENTS.md, else CLAUDE.md. The server keeps it for the agent's
 * prompt; no API answers it.
 */
export interface DeviceFolderRules {
  file: string;
  text: string;
}

/** A chat's device folder as the server stores it. */
export type StoredDeviceFolder = DeviceFolder & { rules?: DeviceFolderRules };
