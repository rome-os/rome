// Devices for tests of what uses a folder on one: a single computer, MacBook,
// whose answers the test gives. How `Devices` itself behaves is tested against
// `startRomeNode`.

import { rs } from "@rstest/core";
import { Effect } from "effect";
import type { DeviceCall, Devices, NotRun } from "../devices/devices.js";

/** The computer does not answer: nothing ran. */
export const OFFLINE = Symbol("offline");

export const MACBOOK = { id: "mac-1", name: "MacBook", platform: "macos" };

/** What `fs.list` answers for a folder. */
export const folderAt = (path: string, ...files: string[]) => ({
  path,
  parent: null,
  entries: files.map((name) => ({ name, type: "file" as const })),
  truncated: false,
});

export function folderDevices(answer: (tool: string, args: Record<string, unknown>) => unknown) {
  return {
    list: () => Effect.succeed([{ ...MACBOOK, abilities: [] }]),
    tools: () =>
      Effect.succeed([
        {
          name: "fs.list",
          description: "",
          readOnly: true,
          ability: "commands_and_files",
          devices: [{ device: MACBOOK.id, inputSchema: {} }],
        },
      ]),
    callTool: rs.fn(({ tool, args }: DeviceCall) =>
      Effect.suspend(() => {
        const value = answer(tool, args);
        return value === OFFLINE
          ? Effect.fail<NotRun>({ _tag: "NotRun", reason: "offline", message: "offline" })
          : Effect.succeed({
              content: [{ type: "text", text: JSON.stringify(value) }],
              structuredContent: value as Record<string, unknown>,
            });
      }),
    ),
  } satisfies Pick<Devices, "list" | "tools" | "callTool">;
}
