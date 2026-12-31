// What Rome says once a mailbox is connected and it has tried to follow its new mail.
// Vocabulary: docs/design/connections.md#intro.

import type { ConnectionIntro } from "./intro.js";

/** Said once the follow is on: what it does and how to stop it. */
export const MAIL_FOLLOWED: ConnectionIntro = {
  en: 'I\'ll tell you when important mail arrives; say "stop mail alerts" to turn this off.',
  "zh-CN": "来了重要邮件我会马上告诉你，不想收就说「别提醒我邮件了」。",
};

/**
 * Said when this attempt did not turn the follow on, and how to try again.
 * It never says the follow is off: one from an earlier connection of the
 * same account outlives a disconnect.
 */
export const MAIL_NOT_FOLLOWED: ConnectionIntro = {
  en: 'I could not turn on mail alerts just now; say "turn on mail alerts" to try again.',
  "zh-CN": "刚才没能自动开启邮件提醒，想再试就说「开启邮件提醒」。",
};
