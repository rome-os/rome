// What a computer lets Rome do, in words for the person who turns it on and for
// the agent that calls it. The actions themselves are in executor.ts and
// computer-use/host.ts.

import { SESSION_API } from "./computer-use/protocol.js";
import { TRANSFER_VERSION } from "./transfer.js";

/** How the bytes of a tool travel. They are a file on the caller's disk, never
 *  part of the arguments or of the answer's text. */
export type ComputerBytes =
  /** One file, copied as `rome-node cp` does, any size. `file` and `path` name
   *  the arguments that hold the caller's path and the computer's. */
  | { by: "copy"; direction: "push"; file: string; path: string }
  | { by: "copy"; direction: "pull"; path: string }
  /** The answer comes as a binary frame, and its body, if any, is of `type`. */
  | { by: "frame"; type: string };

/** One action of a computer, as a tool. A tool whose bytes are copied is no action:
 *  a computer has it when it has file transfers. */
export interface ComputerTool {
  /** The action's name, unique on a computer. */
  name: string;
  description: string;
  /** It changes nothing on the computer. */
  readOnly: boolean;
  /** The JSON schema of its arguments. */
  inputSchema: object;
  /** Absent for a tool that takes and answers text only. */
  bytes?: ComputerBytes;
}

/** What one switch on the computer turns on. */
export interface ComputerAbility {
  /** Where `system.info` lists a capability with this id, its `state` says
   *  whether the computer's system allows the ability. */
  id: string;
  /** The version of that capability the tools are written for. The same names
   *  take other arguments in another version. */
  sessionApi?: number;
  title: string;
  summary: string;
  /** The title and summary by language. */
  labels: Record<string, { title: string; summary: string }>;
  tools: ComputerTool[];
}

const text = { type: "string", minLength: 1 };
const number = { type: "number" };

const input = (properties: Record<string, object>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const FILE_PATH = "The file's full path on the computer; ~ is not expanded.";
/** From the root or a drive. A copy would start any other path where the computer's
 *  program was started, which no caller knows. */
const fullPath = { ...text, pattern: "^([/\\\\]|[A-Za-z]:[/\\\\])" };

const commandsAndFiles: ComputerAbility = {
  id: "commands_and_files",
  title: "Commands and files",
  summary: "Rome runs programs and works with files and folders on this computer.",
  labels: {
    "zh-CN": {
      title: "命令和文件",
      summary: "Rome 可以在这台电脑上运行程序、处理文件和文件夹。",
    },
  },
  tools: [
    {
      name: "exec",
      description:
        "Runs a program on the computer and answers with its exitCode, signal, stdout and stderr once it ends. An exitCode other than 0 is the program's own failure. No shell is involved: for a pipe, a redirection or a builtin, run one, such as sh with -c on macOS and Linux, or powershell.exe with -NoProfile and -Command on Windows. The program gets no input. Rome waits one minute. A program that takes longer goes on running there, but its answer is lost: start a long one in the background with its output in a file, and read the file later. Programs, background ones included, can be stopped when the computer sleeps or loses its connection, so check that a long one reached its end.",
      readOnly: false,
      inputSchema: input(
        {
          command: { ...text, description: "The program: its name or its path." },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Its arguments, one item each, passed on as they are.",
          },
          cwd: {
            ...text,
            description:
              "The full path of the folder it runs in; ~ is not expanded. Without one it runs wherever Rome was started there.",
          },
        },
        ["command"],
      ),
    },
    {
      name: "fs.list",
      description:
        "Lists one folder of the computer: its real path, its parent, and each entry's name and type (dir, file, symlink or other), folders first. At most 1000 entries; truncated says that there are more.",
      readOnly: true,
      inputSchema: input({
        path: {
          ...text,
          description:
            "The folder. A relative path starts at the person's home folder, and ~ is not expanded. Default: the home folder.",
        },
      }),
    },
    {
      name: "fs.read",
      description:
        "Copies one file of the computer, of any size, to Rome's disk and answers with the path of the copy there. Read the copy like any file on Rome's disk. For a folder, call fs.list.",
      readOnly: true,
      inputSchema: input({ path: { ...fullPath, description: FILE_PATH } }, ["path"]),
      bytes: { by: "copy", direction: "pull", path: "path" },
    },
    {
      name: "fs.write",
      description:
        "Copies one file on Rome's disk, of any size, to the computer. The folder it goes to must exist. A file there is replaced only once the whole copy arrived.",
      readOnly: false,
      inputSchema: input(
        {
          file: {
            ...text,
            format: "file",
            description: "The full path of the file on Rome's disk.",
          },
          path: { ...fullPath, description: `${FILE_PATH} It ends with the file's name.` },
        },
        ["file", "path"],
      ),
      bytes: { by: "copy", direction: "push", file: "file", path: "path" },
    },
    {
      name: "fs.mkdir",
      description: "Creates one folder on the computer and answers with its real path.",
      readOnly: false,
      inputSchema: input(
        {
          parent: {
            ...text,
            description:
              "The folder to create it in, which must exist. A relative path starts at the person's home folder, and ~ is not expanded.",
          },
          name: { ...text, description: "The new folder's name, without separators." },
        },
        ["parent", "name"],
      ),
    },
  ],
};

const session = { ...text, description: "The session that computer.bind answered." };
const windowId = { type: "integer", description: "A window's id, from the last answer." };
const windowIds = { type: "array", items: { type: "integer" } };
const element = {
  type: "integer",
  description: "An element's number in the latest tree of that window.",
};

const screenshot = {
  type: "boolean",
  description: "Also takes a picture of the window, a PNG file on Rome's disk.",
};
const png: ComputerBytes = { by: "frame", type: "image/png" };

const appWindows: ComputerAbility = {
  id: "computer_use",
  sessionApi: SESSION_API,
  title: "App windows",
  summary: "Rome sees and uses the windows of apps on this computer.",
  labels: {
    "zh-CN": { title: "应用窗口", summary: "Rome 可以查看和操作这台电脑上应用的窗口。" },
  },
  tools: [
    {
      name: "computer.getApps",
      description:
        "Lists the running apps of the computer that have a window Rome can use, with each app's bundleId and each window's windowId and title. Start here to work in an app's window, or with computer.bind when you know the bundleId. The list can miss a window. To open an app or a URL, run a program with exec.",
      readOnly: true,
      inputSchema: input({
        application: {
          type: "string",
          description: "Only apps that match this name or bundle id.",
        },
      }),
    },
    {
      name: "computer.bind",
      description:
        "Reserves one running app and opens a session on it. Answers with the session, the app's windows, and the Accessibility tree of each window asked for, in which each element has a number. Pass the session to every later call on that app: read with computer.refresh, act with computer.act, and call computer.unbind as soon as you are done. A session outlives your turn, and ends after 3 minutes without a call. If the app only just opened and its tree is almost empty, wait a moment and call computer.refresh with full: true.",
      readOnly: false,
      inputSchema: input(
        {
          bundleId: { ...text, description: "The app, from computer.getApps." },
          instanceId: {
            ...text,
            description: "Which instance, when computer.getApps lists several of the app.",
          },
          windows: {
            ...windowIds,
            description: "The windows to read and follow. Default: all. [] reads none.",
          },
        },
        ["bundleId"],
      ),
    },
    {
      name: "computer.observe",
      description:
        "Changes which windows of a session are followed, and reads the ones that are new to it. A window that opens later is listed with observed: false: name it here with the others to follow it, or read it once with computer.refresh.",
      readOnly: true,
      inputSchema: input(
        {
          session,
          windows: { ...windowIds, description: "All the windows to follow. [] follows none." },
        },
        ["session", "windows"],
      ),
    },
    {
      name: "computer.refresh",
      description:
        "Reads the windows of a session again: the followed ones, or the one named. The tree of a followed window can come as a diff to the last one: ~ marks a changed line, + a new one, and removed elements are listed by number. A diff's revision is one more than that of the tree you have, and an unchanged tree has the same. If it is not, or you no longer have the tree, call this with full: true before you act. Element numbers last 15 seconds, so read again before acting on older ones.",
      readOnly: true,
      inputSchema: input(
        {
          session,
          windowId,
          element: { ...element, description: "Reads only below this element. Needs windowId." },
          full: { type: "boolean", description: "The whole tree instead of changes." },
          screenshot: { ...screenshot, description: `${screenshot.description} Needs windowId.` },
        },
        ["session"],
      ),
      bytes: png,
    },
    {
      name: "computer.act",
      description:
        "Acts in one window and answers with its tree afterwards. Give either action with its fields, or steps, each with a type and its fields, to run up to 32 in order. The fields: click: element, or x and y. set_value: element, value. perform: element and one of the actions listed on it, as name with action and as action in a step. type_text: text. key_press: key, such as cmd+s. scroll: direction, pages, and element or x and y. drag: x, y, toX, toY. Use element numbers from the latest tree of that window. In a field of a web page, click it, press cmd+a to replace its text, then type_text; set_value is for native controls. When the outcome is unknown, the input may have landed, as it often has on a button that redraws itself: call computer.refresh with full: true and check before you act again. For many quick clicks on such buttons, click x and y.",
      readOnly: false,
      inputSchema: input(
        {
          session,
          windowId,
          action: {
            type: "string",
            enum: ["click", "set_value", "perform", "type_text", "key_press", "scroll", "drag"],
          },
          element: {
            ...element,
            description: `${element.description} With steps, the part of the window to read afterwards.`,
          },
          x: number,
          y: number,
          toX: number,
          toY: number,
          value: { type: ["string", "number", "boolean"] },
          name: { type: "string" },
          text: { type: "string" },
          key: { type: "string" },
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          pages: { type: "integer", minimum: 1, maximum: 10 },
          button: { type: "string", enum: ["left", "right", "middle"] },
          clickCount: { type: "integer", minimum: 1, maximum: 3 },
          modifiers: {
            type: "array",
            items: { type: "string", enum: ["command", "control", "option", "shift"] },
          },
          steps: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "object", properties: { type: { type: "string" } }, required: ["type"] },
          },
          screenshot,
        },
        ["session", "windowId"],
      ),
      bytes: png,
    },
    {
      name: "computer.unbind",
      description: "Ends a session and releases its app.",
      readOnly: false,
      inputSchema: input({ session }, ["session"]),
    },
  ],
};

/** Every ability a computer can have, as this version knows them. Which of the
 *  tools one has depends on its version and system: see {@link abilitiesOf}. */
export const COMPUTER_ABILITIES: readonly ComputerAbility[] = [commandsAndFiles, appWindows];

/** An ability as `system.info` describes it under `abilities`. A caller relies on
 *  this shape for computers of later versions, so fields are only added. */
export interface DescribedAbility extends Omit<ComputerAbility, "sessionApi"> {
  /** It is switched on, and the computer's system allows it. */
  on: boolean;
  /** Why it is off, where the computer can tell: `not_allowed` when its system
   *  refuses it, so that no switch in the Rome app helps. */
  offBecause?: "switched_off" | "not_allowed";
  /** Its tools read the person's own data. Absent when the computer does not say. */
  personal?: boolean;
}

/** By the state of the capability that stands for the ability. */
const OFF_BECAUSE: Record<string, DescribedAbility["offBecause"]> = {
  not_set_up: "switched_off",
  needs_permission: "not_allowed",
};

/** What `system.info` says of what the computer can run. */
export interface ComputerAnswer {
  actions: readonly string[];
  /** Absent for a computer without file transfers. */
  transferVersion?: number;
  capabilities: readonly { id: string; state: string; sessionApi?: number; personal?: boolean }[];
}

/** Whether the computer's version is too old for a tool of an ability it has. One
 *  that runs nothing now does not show its version. */
export function lacksTools({
  actions,
  transferVersion = 0,
  capabilities,
}: ComputerAnswer): boolean {
  return COMPUTER_ABILITIES.some(({ id, sessionApi, tools }) => {
    const named = tools.filter(({ name }) => actions.includes(name));
    if (named.length === 0) return false;
    const theirs = capabilities.find((capability) => capability.id === id)?.sessionApi ?? 0;
    if (sessionApi !== undefined && theirs !== sessionApi) return theirs < sessionApi;
    return tools.some((tool) =>
      tool.bytes?.by === "copy" ? transferVersion < TRANSFER_VERSION : !named.includes(tool),
    );
  });
}

/** The abilities of a computer whose `system.info` says this, each with those of
 *  its tools that it has. */
export function abilitiesOf({
  actions,
  transferVersion,
  capabilities,
}: ComputerAnswer): DescribedAbility[] {
  return COMPUTER_ABILITIES.flatMap(({ tools, sessionApi, ...ability }) => {
    const capability = capabilities.find(({ id }) => id === ability.id);
    if (sessionApi !== capability?.sessionApi) return [];
    const having = tools.filter(({ name, bytes }) =>
      bytes?.by === "copy" ? transferVersion === TRANSFER_VERSION : actions.includes(name),
    );
    if (having.length === 0) return [];
    const offBecause = capability && OFF_BECAUSE[capability.state];
    return [
      {
        ...ability,
        on: !capability || capability.state === "on",
        ...(offBecause ? { offBecause } : {}),
        ...(capability?.personal === undefined ? {} : { personal: capability.personal }),
        tools: having,
      },
    ];
  });
}
