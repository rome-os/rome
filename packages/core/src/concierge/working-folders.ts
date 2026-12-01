// A topic chat's working folders: the places its tasks can work in, a Rome
// project or a folder on a device, each with an optional note. The Settings
// dialog and the Concierge's `topic_update` write the same list, and each
// Concierge turn in the chat reads it in its `<working_folders>` header.
// docs/domains/chats.md#working-folder

import {
  WORKING_FOLDER_NOTE_MAX,
  WORKING_FOLDERS_MAX,
  type WorkingFolder,
} from "@rome/api-types/concierge";
import { resolveAgentProjectPath } from "../webchat/projects.js";
import {
  type DeviceFolderDevices,
  deviceFolderErrorReason,
  resolveDeviceFolder,
} from "../webchat/device-folder.js";

/** What checking a list of working folders needs. */
export interface WorkingFolderChecks {
  /** The stored projects' paths, relative to the projects root. */
  projectPaths(): Promise<readonly string[]>;
  /** The device connection. Absent, no device folder can be added. */
  devices?: DeviceFolderDevices;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function noteOf(value: unknown, at: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${at}.note must be a string`);
  // One line: a note is a label, never a block the header would have to frame.
  const note = value.replace(/\s+/g, " ").trim();
  if (note.length > WORKING_FOLDER_NOTE_MAX) {
    throw new Error(`${at}.note is too long: at most ${WORKING_FOLDER_NOTE_MAX} characters`);
  }
  return note || undefined;
}

function sameFolder(a: WorkingFolder, b: WorkingFolder): boolean {
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.path === b.path;
  }
  return a.deviceId === b.deviceId && a.path === b.path;
}

/**
 * Checks `input`, a whole new list of working folders, and answers it as it is
 * stored. A project must be a folder under the projects root. A device folder
 * that `current` already holds stays as it is, so a device that is offline
 * does not block editing a note; a new one is checked as a new chat's device
 * folder is (the device is online, allows remote execution and lists it), and
 * stored with its real path. Throws with the reason for the first entry that
 * fails, naming it by its index.
 */
export async function checkWorkingFolders(
  input: unknown,
  current: readonly WorkingFolder[],
  checks: WorkingFolderChecks,
): Promise<WorkingFolder[]> {
  if (!Array.isArray(input)) throw new Error("workingFolders must be a list");
  if (input.length > WORKING_FOLDERS_MAX) {
    throw new Error(`A topic chat holds at most ${WORKING_FOLDERS_MAX} working folders`);
  }
  let projectPaths: readonly string[] | undefined;
  const folders: WorkingFolder[] = [];
  for (const [index, entry] of input.entries()) {
    const at = `workingFolders[${index}]`;
    if (!isRecord(entry)) throw new Error(`${at} must be an object`);
    const note = noteOf(entry.note, at);
    const path = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!path) throw new Error(`${at}.path is required`);
    let folder: WorkingFolder;
    if (entry.kind === "project") {
      projectPaths ??= await checks.projectPaths();
      folder = { kind: "project", path: resolveAgentProjectPath(path, projectPaths) };
    } else if (entry.kind === "device") {
      const deviceId = typeof entry.deviceId === "string" ? entry.deviceId.trim() : "";
      if (!deviceId) throw new Error(`${at}.deviceId is required`);
      const kept = current.find(
        (stored) =>
          stored.kind === "device" && stored.deviceId === deviceId && stored.path === path,
      );
      if (kept) {
        folder = { ...kept };
      } else {
        if (!checks.devices) throw new Error("Rome has no device connection here");
        const resolved = await resolveDeviceFolder(checks.devices, deviceId, path);
        if (!resolved.ok) {
          throw new Error(
            `${at}: cannot use "${path}" on device ${deviceId}: ${deviceFolderErrorReason(resolved.code)}`,
          );
        }
        folder = { kind: "device", ...resolved.folder };
      }
    } else {
      throw new Error(`${at}.kind must be "project" or "device"`);
    }
    delete folder.note;
    if (note) folder.note = note;
    // The same place twice is one entry: the later note wins.
    const twice = folders.findIndex((other) => sameFolder(other, folder));
    if (twice === -1) folders.push(folder);
    else folders[twice] = folder;
  }
  return folders;
}

function quoted(value: string): string {
  return /["\u0000-\u001f\u007f]/.test(value) ? JSON.stringify(value) : `"${value}"`;
}

function attr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** One working folder as the header lists it, with the chat_start argument that picks it. */
export function workingFolderLine(folder: WorkingFolder): string {
  const where =
    folder.kind === "project"
      ? `Rome project ${quoted(folder.path)}: chat_start project=${quoted(folder.path)}`
      : `folder ${quoted(folder.path)} on device ${quoted(folder.deviceName)}: chat_start deviceFolder={"deviceId":${JSON.stringify(folder.deviceId)},"path":${JSON.stringify(folder.path)}}`;
  const line = `- ${where}${folder.note ? ` (note: ${folder.note})` : ""}`;
  // The note and names are the owner's words; they never close the block.
  return line.replaceAll("<", "‹").replaceAll(">", "›");
}

/**
 * The header a topic chat's Concierge turns open with after
 * `<concierge_chat>`: its working folders, or an empty tag when it has none,
 * so a list emptied since the last turn reads as empty. Each line says how
 * `chat_start` picks the folder.
 */
export function workingFoldersBlock(chatId: string, folders: readonly WorkingFolder[]): string {
  if (folders.length === 0) return `<working_folders chat="${attr(chatId)}"/>`;
  return [
    `<working_folders chat="${attr(chatId)}">`,
    ...folders.map(workingFolderLine),
    "</working_folders>",
  ].join("\n");
}
