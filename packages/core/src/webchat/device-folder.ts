// A folder on a rome-node device that a chat works in: checking it when a
// chat or a topic chat's working folder names it, and reading its rules file
// once, so the agent follows the folder's AGENTS.md as it would locally.

import { Effect } from "effect";
import {
  type DeviceFilesErrorCode,
  type DeviceFilesResponse,
  type DeviceFolder,
  type DeviceFolderCreateErrorCode,
  type DeviceFolderRules,
  type FolderDevice,
  deviceFilesResponseSchema,
  deviceFolderCreatedSchema,
  type StoredDeviceFolder,
} from "@rome/api-types/devices";
import type { Devices, NoAnswer, NotRun } from "../devices/devices.js";

/** What a chat needs from the devices for the folders on them. */
export type DeviceFolderDevices = Pick<Devices, "callTool" | "list" | "tools">;

type Called = { ok: true; value: unknown } | { ok: false; code: string };

/** Calls one of the tools for folders. The code is the device's own when the
 * tool failed there. */
function call(
  devices: DeviceFolderDevices,
  device: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Called> {
  return Effect.runPromise(
    Effect.matchEffect(devices.callTool({ device, tool, args }), {
      onSuccess: ({ structuredContent, isError, content }): Effect.Effect<Called> =>
        Effect.succeed(
          isError
            ? { ok: false, code: /^\w+(?=: )/.exec(String(content[0]?.text))?.[0] ?? "unavailable" }
            : { ok: true, value: structuredContent },
        ),
      onFailure: (failure) =>
        Effect.map(
          notCalledCode(devices, device, failure),
          (code): Called => ({ ok: false, code }),
        ),
    }),
  );
}

function notCalledCode(
  devices: DeviceFolderDevices,
  id: string,
  failure: NotRun | NoAnswer,
): Effect.Effect<string> {
  if (failure._tag === "NoAnswer") return Effect.succeed("unavailable");
  switch (failure.reason) {
    case "offline":
    case "no_such_device":
      return Effect.succeed("offline");
    case "bad_arguments":
      return Effect.succeed("invalid_args");
    case "unknown_tool":
      // A device with other tools on has a version without this one. One with
      // none lets Rome do nothing.
      return Effect.map(devices.tools(), (tools) =>
        tools.some((tool) => tool.devices.some(({ device }) => device === id))
          ? "upgrade_required"
          : "unavailable",
      );
    default:
      return Effect.succeed("unavailable");
  }
}

const listErrors = new Set<string>([
  "offline",
  "upgrade_required",
  "not_found",
  "not_a_directory",
  "permission_denied",
]);
const createErrors = new Set<string>([...listErrors, "already_exists", "invalid_name"]);

/** Lists one folder on a device, its home folder without `path`. */
export async function listFolder(
  devices: DeviceFolderDevices,
  deviceId: string,
  path?: string,
): Promise<{ ok: true; folder: DeviceFilesResponse } | { ok: false; code: DeviceFilesErrorCode }> {
  const called = await call(devices, deviceId, "fs.list", path ? { path } : {});
  if (!called.ok)
    return {
      ok: false,
      code: listErrors.has(called.code) ? (called.code as DeviceFilesErrorCode) : "unavailable",
    };
  const folder = deviceFilesResponseSchema.safeParse(called.value);
  return folder.success ? { ok: true, folder: folder.data } : { ok: false, code: "unavailable" };
}

/** Creates the folder `name` in `parent` on a device. */
export async function createFolder(
  devices: DeviceFolderDevices,
  deviceId: string,
  parent: string,
  name: string,
): Promise<{ ok: true; path: string } | { ok: false; code: DeviceFolderCreateErrorCode }> {
  const called = await call(devices, deviceId, "fs.mkdir", { parent, name });
  if (!called.ok) {
    if (called.code === "invalid_args") return { ok: false, code: "invalid_name" };
    return {
      ok: false,
      code: createErrors.has(called.code)
        ? (called.code as DeviceFolderCreateErrorCode)
        : "unavailable",
    };
  }
  const created = deviceFolderCreatedSchema.safeParse(called.value);
  return created.success
    ? { ok: true, path: created.data.path }
    : { ok: false, code: "unavailable" };
}

/** The devices a chat can work in a folder of: those that let Rome list one, and
 * those that would after an update. */
export function devicesWithFolders(devices: DeviceFolderDevices): Promise<FolderDevice[]> {
  return Effect.runPromise(
    Effect.gen(function* () {
      // The list first: reading it is how Rome learns what a new computer has.
      const all = yield* devices.list();
      const tools = yield* devices.tools();
      const having = (some: typeof tools) =>
        new Set(some.flatMap((tool) => tool.devices.map(({ device }) => device)));
      const listing = having(tools.filter(({ name }) => name === "fs.list"));
      // One with no tool on may only be switched off, which no update changes.
      const on = having(tools);
      return all.flatMap(({ id, name, platform, needsUpdate }): FolderDevice[] => {
        const device = { id, name, platform: platform ?? null };
        if (listing.has(id)) return [device];
        return needsUpdate && on.has(id) ? [{ ...device, needsUpdate: true }] : [];
      });
    }),
  );
}

export type ResolvedDeviceFolder =
  | { ok: true; folder: DeviceFolder; listing: DeviceFilesResponse }
  | { ok: false; code: DeviceFilesErrorCode };

/**
 * `path` as `fs.list` takes it. The device resolves a path against the home
 * folder and runs no shell, so a `~` would stay a folder named `~`: `~/code`
 * goes as `code`, and `~` alone as no path, which lists the home folder.
 */
export function homeRelativePath(path: string): string | undefined {
  if (path === "~") return undefined;
  if (/^~[\\/]/.test(path)) return path.slice(2) || undefined;
  return path;
}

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
  const find = () =>
    Effect.runPromise(devices.list()).then(
      (all) => all.find(({ id }) => id === deviceId),
      () => undefined,
    );
  const first = find();
  const listing = await listFolder(devices, deviceId, homeRelativePath(path));
  if (!listing.ok) return listing;
  // The listing may have been what started Rome Node, which the list does not.
  const device = (await first) ?? (await find());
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
      return "the Rome program on the device is too old to list folders";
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

/**
 * The programs that print `file`, in the order tried: which one a device has is
 * known only by starting it. The whole file: rome-node cuts no exec output, and
 * one whose reply would pass its 32 MiB frame fails with `output_too_large`,
 * which leaves the chat with no rules file.
 */
const printing = (file: string) => [
  { command: "cat", args: ["--", file] },
  { command: "cmd.exe", args: ["/d", "/c", "type", file] },
];

/**
 * Reads the whole root rules file of `folder`, AGENTS.md else CLAUDE.md, once.
 * `listing` is the folder's listing when it is at hand: a file it does not
 * show is not asked for. Null when the folder has neither file or the device
 * cannot read it; a folder without rules is still a folder to work in.
 */
export async function readDeviceFolderRules(
  devices: DeviceFolderDevices,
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
    for (const program of printing(file)) {
      const ran = await call(devices, folder.deviceId, "exec", { ...program, cwd: folder.path });
      if (!ran.ok) {
        if (ran.code === "exec_failed") continue;
        // A device that is gone or refuses to run anything answers the same for
        // the next file.
        return null;
      }
      const result = ran.value as { exitCode?: unknown; stdout?: unknown } | undefined;
      if (result?.exitCode === 0 && typeof result.stdout === "string" && result.stdout.trim())
        return { file, text: result.stdout };
      break;
    }
  }
  return null;
}

/** A device folder as an API answers it: without the rules file the agent reads. */
export function publicDeviceFolder(folder: StoredDeviceFolder): DeviceFolder {
  const { rules: _rules, ...rest } = folder;
  return rest;
}
