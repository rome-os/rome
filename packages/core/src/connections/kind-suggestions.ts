// What each kind of connection suggests turning on once an account of it is
// connected, and what the guardian can say then. Each descriptor spreads its
// own entry. Every example is something Rome does today:
// kind-suggestions.test.ts names what each one rests on.
// Vocabulary: docs/design/connections.md#suggestion.

import type { ConnectionIntro, ConnectionSuggestion } from "@rome/api-types/connection-suggestions";

/** Gmail: the Concierge watches the inbox, told at once and in the digest. */
const GMAIL_SUGGESTION: ConnectionSuggestion = {
  id: "gmail.inbox",
  title: { en: "Watch my inbox", "zh-CN": "帮我看收件箱" },
  note: {
    en: "I'll watch your inbox: important new mail I tell you at once, the rest in a summary at {digestTimes} each day.",
    "zh-CN": "开启后我会帮你看收件箱：重要的新邮件马上告诉你，其余的每天 {digestTimes} 汇总一次。",
  },
  examples: [
    { en: "Only my boss's emails", "zh-CN": "只要老板的邮件" },
    { en: "Stop telling me about newsletters", "zh-CN": "别再提醒我 newsletter" },
    { en: "Any important email today?", "zh-CN": "今天有什么重要邮件？" },
  ],
  follow: {
    choices: [
      {
        delivery: "now",
        label: { en: "Tell me about important mail at once", "zh-CN": "重要邮件马上告诉我" },
        preselected: true,
      },
      {
        delivery: "digest",
        label: { en: "Sum up the rest morning and evening", "zh-CN": "每天早晚汇总一次" },
        preselected: true,
      },
    ],
  },
};

/** Gmail's intro, when its card cannot show. */
const GMAIL_INTRO: ConnectionIntro = {
  examples: [
    { en: "Any important email today?", "zh-CN": "今天有什么重要邮件？" },
    {
      en: "Find the contract Alex emailed me last month",
      "zh-CN": "找一下上个月 Alex 发的合同邮件",
    },
  ],
};

const GITHUB_EXAMPLES: ConnectionIntro["examples"] = [
  { en: "What's the status of rome-os/rome#3384?", "zh-CN": "rome-os/rome#3384 现在什么状态？" },
  {
    en: "Every morning at 9, sum up my PRs and issues",
    "zh-CN": "每天早上 9 点汇总我的 PR 和 issue",
  },
  {
    en: "This PR's CI failed, take a look: <link>",
    "zh-CN": "这个 PR 的 CI 挂了，帮我看看：<链接>",
  },
];

/** A kind's declaration, as its descriptor carries it. */
export interface KindSuggestions {
  suggestion?: ConnectionSuggestion;
  intro?: ConnectionIntro;
}

/** By connection kind; a kind left out declares nothing. */
export const KIND_SUGGESTIONS = {
  google: { suggestion: GMAIL_SUGGESTION, intro: GMAIL_INTRO },
  github: { intro: { examples: GITHUB_EXAMPLES } },
  github_app: {
    intro: {
      lead: {
        en: "Rome reaches only the repositories where you installed its GitHub App.",
        "zh-CN": "Rome 只能看到你装了 GitHub App 的仓库。",
      },
      examples: GITHUB_EXAMPLES,
    },
  },
  telegram: {
    intro: {
      examples: [
        {
          en: "Message your bot @{handle} in Telegram: that's talking to Rome",
          "zh-CN": "在 Telegram 里私聊你的机器人 @{handle}，就是在和 Rome 说话",
        },
        {
          en: "In Telegram: remind me to pay rent tomorrow at 9",
          "zh-CN": "在 Telegram 里说：明早 9 点提醒我交房租",
        },
      ],
    },
  },
  whatsapp: {
    intro: {
      examples: [
        { en: "Who messaged me on WhatsApp today?", "zh-CN": "WhatsApp 里今天谁找过我？" },
        {
          en: "Sum up my recent WhatsApp chat with Alex",
          "zh-CN": "把我和 Alex 最近的 WhatsApp 聊天总结一下",
        },
      ],
    },
  },
  linkedin: {
    intro: {
      examples: [
        { en: "Who messaged me on LinkedIn lately?", "zh-CN": "LinkedIn 上最近谁给我发了消息？" },
        {
          en: "Sum up my LinkedIn conversation with Alex",
          "zh-CN": "总结一下我和 Alex 的 LinkedIn 对话",
        },
      ],
    },
  },
  feishu: {
    intro: {
      examples: [
        {
          en: "Message the bot in Feishu: that's talking to Rome",
          "zh-CN": "在飞书里私聊机器人，就是在和 Rome 说话",
        },
        {
          en: "Add the bot to a group and @ it with a question",
          "zh-CN": "把机器人拉进群，@它提问",
        },
      ],
    },
  },
  discord_app: {
    intro: {
      examples: [
        {
          en: "@Rome or DM it in Discord: that's talking to Rome",
          "zh-CN": "在 Discord 里 @Rome 或私聊它，就是在和 Rome 说话",
        },
        {
          en: "Sum up what #general talked about today",
          "zh-CN": "总结一下 #general 今天聊了什么",
        },
      ],
    },
  },
  slack_app: {
    intro: {
      examples: [
        { en: "@Rome or DM it in Slack", "zh-CN": "在 Slack 里 @Rome 或私聊它" },
        {
          en: "Add Rome to #channel and have it sum up today's talk",
          "zh-CN": "把 Rome 拉进 #频道，让它总结今天的讨论",
        },
      ],
    },
  },
  agents: {
    intro: {
      examples: [
        { en: "Tell my Dot …", "zh-CN": "跟我的 Dot 说……" },
        {
          en: "Show me their talks with Rome on the Assistants page",
          "zh-CN": "在 Assistants 页面看它们和 Rome 的对话",
        },
      ],
    },
  },
} satisfies Record<string, KindSuggestions>;
