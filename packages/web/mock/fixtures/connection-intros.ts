// What Rome posts once an account is connected (docs/design/connections.md#intro).

import type { TranscriptPart } from "@rome/api-types/chat";

const intro = (content: string) => ({ type: "text", content }) as TranscriptPart;

export const INTRO_GITHUB = intro(
  "GitHub (by repository) 已连接。装了 Rome GitHub App 的仓库都可以直接问我，比如「汇总一下我还没合并的 PR」。",
);

export const INTRO_HEALTH = intro(
  "Apple 健康 已连接。想每天收健康总结，就说「每天早上 9 点给我健康总结」。",
);

export const INTRO_GMAIL = intro(
  "Gmail 已连接。来了重要邮件我会马上告诉你，不想收就说「别提醒我邮件了」。",
);
