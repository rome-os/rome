// What Outlook declares for once it is connected. Hung on the microsoft
// connection's provider definition (oauth/oauth-providers.ts).
// Vocabulary: docs/design/connections.md#intro.

import type { AutoFollow, ConnectionIntro } from "../intro.js";

export const OUTLOOK_AUTO_FOLLOW: AutoFollow = {
  kinds: { new_mail: true },
  intro: {
    en: 'I\'ll tell you when important mail arrives; say "stop mail alerts" to turn this off.',
    "zh-CN": "来了重要邮件我会马上告诉你，不想收就说「别提醒我邮件了」。",
  },
};

/** Said when mail alerts did not turn on. */
export const OUTLOOK_INTRO: ConnectionIntro = {
  en: 'Ask me about your mail, such as "any important email today?"',
  "zh-CN": "邮件可以直接问我，比如「今天有什么重要邮件？」",
};
