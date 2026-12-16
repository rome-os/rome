// What Outlook suggests once connected: the Concierge watches the inbox, as
// it does Gmail's, and what the guardian can say when no card shows. Hung on
// the microsoft connection's provider definition (oauth/oauth-providers.ts).
// Vocabulary: docs/design/connections.md#suggestion.

import type { ConnectionIntro, ConnectionSuggestion } from "@rome/api-types/connection-suggestions";

/** Outlook: the Concierge watches the inbox and tells what is important at once; the digest is opt-in. */
export const OUTLOOK_SUGGESTION: ConnectionSuggestion = {
  id: "outlook.inbox",
  title: { en: "Watch my inbox", "zh-CN": "帮我看收件箱" },
  note: {
    en: "I'll watch your Outlook inbox and tell you about important new mail at once. If you like, I can also sum up the rest at {digestTimes} each day. Later you can also say \"only my boss's emails\".",
    "zh-CN":
      "开启后我会帮你看 Outlook 收件箱，重要的新邮件马上告诉你；需要的话，也可以勾上每天 {digestTimes} 把其余的汇总一次。之后也可以跟我说「只要老板的邮件」。",
  },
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
        // Off until picked: the note offers it, it does not promise it.
        preselected: false,
      },
    ],
  },
};

/** Outlook's intro, when its card cannot show. */
export const OUTLOOK_INTRO: ConnectionIntro = {
  examples: [
    { en: "Any important Outlook mail today?", "zh-CN": "今天 Outlook 里有什么重要邮件？" },
    {
      en: "Find the quote Alex sent me last week",
      "zh-CN": "找一下上周 Alex 发的报价邮件",
    },
  ],
};
