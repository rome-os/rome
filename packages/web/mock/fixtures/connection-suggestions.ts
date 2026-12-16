// What Rome posts once an account is connected (docs/design/connections.md#suggestion):
// a suggestion's card, open or settled, and an intro as a message of its own.

import type { TranscriptPart } from "@rome/api-types/chat";
import { suggestionCardUi, type SuggestionCardView } from "@rome/api-types/connection-suggestions";

const card = (toolUseId: string, view: SuggestionCardView, text: string) =>
  ({
    type: "widget",
    toolUseId,
    appId: "core",
    text,
    ui: suggestionCardUi(view),
  }) as TranscriptPart;

const BUTTONS = { skip: "不用了", accept: "开启", pickOne: "至少选一项" };

/** Gmail's card as it shows once connected: only telling at once picked. */
export const SUGGESTION_GMAIL_OPEN = card(
  "connection-suggestion:mock-gmail",
  {
    title: "Gmail 已连接",
    note: "开启后我会帮你看收件箱，重要的新邮件马上告诉你；需要的话，也可以勾上每天 09:00 和 18:00 把其余的汇总一次。之后也可以跟我说「只要老板的邮件」。",
    choices: [
      { value: "now", label: "重要邮件马上告诉我" },
      { value: "digest", label: "每天早晚汇总一次" },
    ],
    picked: ["now"],
    buttons: BUTTONS,
  },
  "Gmail 已连接",
);

const HEALTH_NOTE =
  "开启后每天早上 9 点发你一份健康总结：睡眠、步数、静息心率和 HRV，有异常会标出来。之后也可以跟我说「改成每天 8 点」。";

/** Apple Health's card before it is answered. */
export const SUGGESTION_HEALTH_OPEN = card(
  "connection-suggestion:mock-health-open",
  { title: "Apple 健康 已连接", icon: "heart", note: HEALTH_NOTE, buttons: BUTTONS },
  "Apple 健康 已连接",
);

/** Apple Health's card once turned on. */
export const SUGGESTION_HEALTH_ON = card(
  "connection-suggestion:mock-health",
  {
    title: "Apple 健康 已连接",
    icon: "heart",
    note: HEALTH_NOTE,
    settled: "已开启：每日健康总结",
  },
  "Apple 健康 已连接",
);

/** Outlook's card, the same as Gmail's: it shows once the inbox can be watched. */
export const SUGGESTION_OUTLOOK_OPEN = card(
  "connection-suggestion:mock-outlook",
  {
    title: "Outlook 已连接",
    note: "开启后我会帮你看 Outlook 收件箱，重要的新邮件马上告诉你；需要的话，也可以勾上每天 09:00 和 18:00 把其余的汇总一次。之后也可以跟我说「只要老板的邮件」。",
    choices: [
      { value: "now", label: "重要邮件马上告诉我" },
      { value: "digest", label: "每天早晚汇总一次" },
    ],
    picked: ["now"],
    buttons: BUTTONS,
  },
  "Outlook 已连接",
);

/** GitHub's intro, which has no card. */
export const SUGGESTION_GITHUB_INTRO = {
  type: "text",
  content: [
    "GitHub (by repository) 已连接，你可以这样跟我说：",
    "Rome 只能看到你装了 GitHub App 的仓库。",
    "- 「rome-os/rome#3384 现在什么状态？」",
    "- 「每天早上 9 点汇总我的 PR 和 issue」",
    "- 「这个 PR 的 CI 挂了，帮我看看：<链接>」",
  ].join("\n"),
} as TranscriptPart;
