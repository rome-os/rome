// What Rome says as the agent starts slow work before it has said anything,
// such as handing a task off or searching the web: one short line that names
// the work, so the guardian hears more than a tone. Each kind of work has a
// few lines, taken in turn. Quick calls, such as reading memory or the task
// list, have none: the thinking tone covers them.

import { bareTool } from "../lib/tool-name.js";
import type { ReplyLanguage } from "./speakable.js";

type Lines = Record<ReplyLanguage, readonly string[]>;

const HAND_OFF: Lines = {
  zh: ["好，我交给人去办。", "好，我安排人去做。"],
  en: ["Okay, I'll hand this off.", "Sure, I'll get someone on it."],
};
const PASS_ON: Lines = {
  zh: ["好，我转告一下。", "好，我跟那边说一声。"],
  en: ["Okay, I'll pass that on.", "Sure, I'll let them know."],
};
const TASK_PROGRESS: Lines = {
  zh: ["我看看那边做到哪了。", "我看一下那边的进展。"],
  en: ["Let me see how that's going.", "Let me check on that task."],
};
const WEB: Lines = {
  zh: ["我上网查一下。", "我搜一下。"],
  en: ["Let me look that up.", "Let me search for that."],
};
const PERSONAL_DATA: Lines = {
  zh: ["我看一下你的数据。", "我翻一下你的记录。"],
  en: ["Let me check your data.", "Let me look at your records."],
};
const DEVICE: Lines = {
  zh: ["我在你设备上看一下。", "我去你设备上看看。"],
  en: ["Let me check on your device.", "Let me look on your device."],
};
const ROUTINES: Lines = {
  zh: ["我看看你的定时任务。", "我翻一下定时任务。"],
  en: ["Let me check your routines.", "Let me look at your routines."],
};
const HISTORY: Lines = {
  zh: ["我翻一下聊天记录。", "我往前翻翻聊天。"],
  en: ["Let me look back through the chat.", "Let me check the earlier messages."],
};

/** The lines for each kind of slow work, by tool or action name without its prefix. */
const LINES: Record<string, Lines> = {
  chat_start: HAND_OFF,
  chat_send: PASS_ON,
  chat_read: TASK_PROGRESS,
  websearch: WEB,
  webfetch: WEB,
  personal_data_catalog: PERSONAL_DATA,
  personal_data_query: PERSONAL_DATA,
  read_devices: DEVICE,
  run_on_device: DEVICE,
  device: DEVICE,
  device_describe: DEVICE,
  device_run: DEVICE,
  read_routines: ROUTINES,
  fetch_channel_history: HISTORY,
};

const ACTION_TOOL = "execute_action";
const ACTION_NAME = /"action_name"\s*:\s*"([^"]+)"/u;

/**
 * What a tool call does, as far as `input`, its input's JSON so far, tells:
 * the tool, or for an action call the action. Null until an action call
 * names its action.
 */
export function workOf(tool: string, input: string): string | null {
  const bare = bareTool(tool);
  if (bare !== ACTION_TOOL) return bare;
  const action = ACTION_NAME.exec(input)?.[1];
  if (!action) return null;
  // Each thing a device does is an action of its own.
  return action.startsWith("device:") ? "device" : bareTool(action);
}

/** The lines of one conversation: each kind of work takes its lines in turn. */
export interface WorkingLines {
  /** The next line for `work`, or null for work that needs none. */
  next(work: string, language: ReplyLanguage): string | null;
}

export function createWorkingLines(): WorkingLines {
  const taken = new Map<Lines, number>();
  return {
    next(work, language) {
      const kind = LINES[work];
      if (!kind) return null;
      const nth = taken.get(kind) ?? 0;
      taken.set(kind, nth + 1);
      const lines = kind[language];
      return lines[nth % lines.length] ?? null;
    },
  };
}
