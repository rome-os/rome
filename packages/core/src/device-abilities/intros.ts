// What Rome says once a device's capability is connected. The words are core's,
// so every version of the phone's app gets the same line.
// Vocabulary: docs/design/connections.md#intro.

import type { ConnectionIntro } from "../connections/intro.js";

/** Each capability's intro, by the id the device reports. One not listed here says nothing. */
export const DEVICE_INTROS: Readonly<Record<string, ConnectionIntro>> = {
  apple_health: {
    en: 'For a daily health summary, say "send me a health summary every morning at 9".',
    "zh-CN": "想每天收健康总结，就说「每天早上 9 点给我健康总结」。",
  },
  apple_calendar: {
    en: "Just tell me to add, move or cancel an event, or send a screenshot of one to add.",
    "zh-CN": "加日程、改时间、取消，都可以直接跟我说，发张活动截图也行。",
  },
};
