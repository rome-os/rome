// What a computer lets Rome do, in words for the person who turns it on and for
// the agent that calls it. The actions themselves are in executor.ts and
// computer-use/host.ts.

import { SESSION_API } from "./computer-use/protocol.js";

/** One action of a computer, as a tool. */
export interface ComputerTool {
  /** The action's name, unique on a computer. */
  name: string;
  description: string;
  /** It changes nothing on the computer. */
  readOnly: boolean;
  /** The JSON schema of its arguments. */
  inputSchema: object;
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
        "Lists the running apps of the computer that have a window Rome can use, with each app's bundleId and each window's windowId and title. Start here to work in an app's window, then call computer.bind.",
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
        "Reserves one running app and opens a session on it. Answers with the session, the app's windows, and the Accessibility tree of each window asked for, in which each element has a number. A session ends after 3 minutes without a call: call computer.unbind as soon as you are done.",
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
        "Changes which windows of a session are followed, and reads the ones that are new to it.",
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
        "Reads the windows of a session again: the followed ones, or the one named. A followed window's tree can come as changes to the last one: ~ marks a changed line and + a new one. Element numbers last 15 seconds, so read again before acting on older ones.",
      readOnly: true,
      inputSchema: input(
        {
          session,
          windowId,
          element: { ...element, description: "Reads only below this element. Needs windowId." },
          full: { type: "boolean", description: "The whole tree instead of changes." },
        },
        ["session"],
      ),
    },
    {
      name: "computer.act",
      description:
        "Acts in one window and answers with its tree afterwards. Give either action with its fields, or steps, each with a type and its fields, to run up to 32 in order. The fields: click: element, or x and y. set_value: element, value. perform: element and one of the actions listed on it, as name with action and as action in a step. type_text: text. key_press: key, such as cmd+s. scroll: direction, pages, and element or x and y. drag: x, y, toX, toY. When the outcome is unknown, call computer.refresh with full before you act again.",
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
        },
        ["session", "windowId"],
      ),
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
}

/** The abilities of a computer that runs `actions`, each with those of its tools. */
export function abilitiesOf({
  actions,
  capabilities,
}: {
  actions: readonly string[];
  capabilities: readonly { id: string; state: string; sessionApi?: number }[];
}): DescribedAbility[] {
  return COMPUTER_ABILITIES.flatMap(({ tools, sessionApi, ...ability }) => {
    const capability = capabilities.find(({ id }) => id === ability.id);
    if (sessionApi !== capability?.sessionApi) return [];
    const having = tools.filter(({ name }) => actions.includes(name));
    if (having.length === 0) return [];
    return [{ ...ability, on: !capability || capability.state === "on", tools: having }];
  });
}
