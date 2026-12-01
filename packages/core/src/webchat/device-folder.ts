// A folder on a rome-node device that a chat works in: checking it when a
// chat or a topic chat's working folder names it, and reading its rules file
// once, so the agent follows the folder's AGENTS.md as it would locally.

import type {
  DeviceFilesErrorCode,
  DeviceFilesResponse,
  DeviceFolder,
  DeviceFolderRules,
  DeviceList,
  StoredDeviceFolder,
} from "@rome/api-types/devices";

/** What checking a device folder needs from the device connection (desktops/node-devices.ts). */
export interface DeviceFolderDevices {
  listFiles(
    deviceId: string,
    path?: string,
  ): Promise<{ ok: true; folder: DeviceFilesResponse } | { ok: false; code: DeviceFilesErrorCode }>;
  listDevices(): Promise<DeviceList | null>;
}

/** What reading a device folder's rules file needs from the device connection. */
export interface DeviceFolderReader {
  runAction(
    deviceId: string,
    action: string,
    args: unknown,
  ): Promise<{ ok: true; result: unknown } | { ok: false; code: string; message: string }>;
}

export type ResolvedDeviceFolder =
  | { ok: true; folder: DeviceFolder; listing: DeviceFilesResponse }
  | { ok: false; code: DeviceFilesErrorCode };

/**
 * Checks that `path` is a folder Rome can use on device `deviceId`: the
 * device is online, lets Rome run actions (a device with remote execution
 * turned off refuses the listing), and lists the folder. Answers the real path
 * the device reports, with the device's name and platform as a snapshot, so a
 * prompt names the folder even while the device is offline.
 */
export async function resolveDeviceFolder(
  devices: DeviceFolderDevices,
  deviceId: string,
  path: string,
): Promise<ResolvedDeviceFolder> {
  // The listing is the only request to the device; the name and platform
  // come from Cloud's list, which probes nothing.
  const [listing, list] = await Promise.all([
    devices.listFiles(deviceId, path),
    devices.listDevices(),
  ]);
  if (!listing.ok) return listing;
  const device = list?.devices.find((item) => item.id === deviceId);
  return {
    ok: true,
    folder: {
      deviceId,
      deviceName: device?.name ?? deviceId,
      platform: device?.platform ?? null,
      path: listing.folder.path,
    },
    listing: listing.folder,
  };
}

/** Why a device folder cannot be used, in words an agent can pass on. */
export function deviceFolderErrorReason(code: string): string {
  switch (code) {
    case "offline":
      return "the device is offline";
    case "upgrade_required":
      return "rome-node on the device is too old to list folders";
    case "not_found":
      return "the folder does not exist on the device";
    case "not_a_directory":
      return "the path is not a folder";
    case "permission_denied":
      return "the device may not read the folder";
    default:
      return "Rome could not reach the folder; the device may have remote execution turned off";
  }
}

/** The rules files read from a device folder's root, in the order tried. */
export const DEVICE_FOLDER_RULES_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
/** The most of a rules file Rome reads, in bytes. */
export const DEVICE_FOLDER_RULES_MAX_BYTES = 32 * 1024;

/**
 * The start of `text` that fits in `maxBytes` of UTF-8, never cutting a
 * character in two.
 */
function cutToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // Step back over continuation bytes to the start of a character.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

/**
 * The program that prints the first `bytes` bytes of `file`, one of
 * {@link DEVICE_FOLDER_RULES_FILES}, in the working folder on `platform`.
 * Windows has no `head`, so PowerShell reads the bytes; `file` is a fixed
 * name of ours, never input, so it is safe inside the script.
 */
function readCommand(
  platform: string | null,
  file: (typeof DEVICE_FOLDER_RULES_FILES)[number],
  bytes: number,
) {
  if (platform === "windows" || platform === "win32") {
    const script = [
      `$f = [IO.File]::OpenRead([IO.Path]::Combine((Get-Location).Path, '${file}'))`,
      `$b = New-Object byte[] ${bytes}`,
      "$n = $f.Read($b, 0, $b.Length)",
      "$f.Close()",
      "$o = [Console]::OpenStandardOutput()",
      "$o.Write($b, 0, $n)",
      "$o.Flush()",
    ].join("; ");
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
    };
  }
  return { command: "head", args: ["-c", String(bytes), "--", file] };
}

/**
 * Reads the root rules file of `folder`, AGENTS.md else CLAUDE.md, once, with
 * one `exec` on the device, capped at {@link DEVICE_FOLDER_RULES_MAX_BYTES}.
 * `listing` is the folder's listing when it is at hand: a file it does not
 * show is not asked for. Null when the folder has neither file or the device
 * cannot read it; a folder without rules is still a folder to work in.
 */
export async function readDeviceFolderRules(
  reader: DeviceFolderReader,
  folder: DeviceFolder,
  listing?: DeviceFilesResponse,
): Promise<DeviceFolderRules | null> {
  const listed = (name: string) =>
    !listing ||
    listing.truncated ||
    listing.entries.some(
      (entry) => entry.name === name && (entry.type === "file" || entry.type === "symlink"),
    );
  for (const file of DEVICE_FOLDER_RULES_FILES.filter(listed)) {
    const ran = await reader.runAction(folder.deviceId, "exec", {
      ...readCommand(folder.platform, file, DEVICE_FOLDER_RULES_MAX_BYTES + 1),
      cwd: folder.path,
    });
    if (!ran.ok) {
      // A device that is gone or refuses to run anything answers the same for
      // the next file.
      if (ran.code !== "exec_failed") return null;
      continue;
    }
    const result = ran.result as { exitCode?: unknown; stdout?: unknown } | null;
    if (result?.exitCode !== 0 || typeof result.stdout !== "string") continue;
    const cut = cutToBytes(result.stdout, DEVICE_FOLDER_RULES_MAX_BYTES);
    if (!cut.text.trim()) continue;
    return { file, text: cut.text, truncated: cut.truncated };
  }
  return null;
}

/** A device folder as an API answers it: without the rules file the agent reads. */
export function publicDeviceFolder(folder: StoredDeviceFolder): DeviceFolder {
  const { rules: _rules, ...rest } = folder;
  return rest;
}
