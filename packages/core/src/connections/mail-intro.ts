// What Gmail and Outlook declare for once they are connected. Hung on both
// provider definitions (oauth/oauth-providers.ts).
// Vocabulary: docs/design/connections.md#intro.

import type { AutoFollow } from "./intro.js";

export const MAIL_AUTO_FOLLOW: AutoFollow = {
  kinds: { new_mail: true },
  intro: {
    en: 'I\'ll tell you when important mail arrives; say "stop mail alerts" to turn this off.',
    "zh-CN": "来了重要邮件我会马上告诉你，不想收就说「别提醒我邮件了」。",
  },
  failed: {
    en: 'I could not turn on mail alerts just now; say "turn on mail alerts" to try again.',
    "zh-CN": "刚才没能自动开启邮件提醒，想再试就说「开启邮件提醒」。",
  },
};
