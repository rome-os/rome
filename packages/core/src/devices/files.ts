// The files on Rome's disk that bytes of devices come from and go to.

import { access, constants, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Exit } from "effect";
import type { ToolResult } from "./devices.js";
import { notRun } from "./outcomes.js";

/** Runs `use` with a new folder that only Rome's user can open. The folder stays
 *  when the result is one, for the caller to move or delete. */
export const inNewFolder = <E>(use: (folder: string) => Effect.Effect<ToolResult, E>) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() => mkdtemp(join(tmpdir(), "rome-device-"))),
    use,
    (folder, exit) =>
      Exit.isSuccess(exit) && !exit.value.isError
        ? Effect.void
        : Effect.promise(() => rm(folder, { recursive: true, force: true })),
  );

/** The block that names a file in a tool's result. */
export const fileBlock = (path: string, size: number, mimeType?: string) => ({
  type: "resource_link",
  uri: pathToFileURL(path).href,
  name: basename(path),
  size,
  ...(mimeType ? { mimeType } : {}),
});

/** The longest file name that Linux and macOS take, in bytes. */
const NAME_BYTES = 255;

/** The name for a copy of a device's file, whichever way its system writes paths. */
export function nameOf(path: string): string {
  const name = path.split(/[/\\]/).at(-1) ?? "";
  if (name === "" || name === "." || name === "..") return "file";
  return Buffer.byteLength(name) > NAME_BYTES ? `file${extname(name).slice(0, 20)}` : name;
}

/** Fails unless `path` is a file that Rome can send. */
export const sendable = (path: string) =>
  Effect.promise(async () => {
    if (!isAbsolute(path)) return false;
    return access(path, constants.R_OK)
      .then(() => stat(path))
      .then((found) => found.isFile())
      .catch(() => false);
  }).pipe(
    Effect.flatMap((readable) => {
      if (readable) return Effect.void;
      return Effect.fail(
        notRun(
          "bad_arguments",
          `Rome has no file that it can read at "${path}", so nothing was sent. Give the full path of a file on Rome's disk.`,
        ),
      );
    }),
  );
