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
    en: "I'll watch your inbox: important new mail at once, other worthwhile items can appear in your briefs when they are enabled. Say 'stop mail alerts' to turn this off.",
    "zh-CN":
      "我会帮你看收件箱：重要的新邮件马上告诉你，其余值得一提的可放进已开启的简报。不想收提醒，跟我说「别提醒我邮件了」。",
  },
  follow: { automatic: true, kinds: { new_mail: true } },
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
