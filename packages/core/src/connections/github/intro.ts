// What the GitHub connections say once connected: no card, only things the
// guardian can say. Hung on each provider definition
// (oauth/oauth-providers.ts): `github`, the whole account, and `github_app`,
// the repositories Rome's GitHub App is installed on.
// Vocabulary: docs/design/connections.md#intro.

import type { ConnectionIntro } from "@rome/api-types/connection-suggestions";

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

/** GitHub, the whole account. */
export const GITHUB_INTRO: ConnectionIntro = { examples: GITHUB_EXAMPLES };

/** GitHub by repository: it reaches only where the App is installed. */
export const GITHUB_APP_INTRO: ConnectionIntro = {
  lead: {
    en: "Rome reaches only the repositories where you installed its GitHub App.",
    "zh-CN": "Rome 只能看到你装了 GitHub App 的仓库。",
  },
  examples: GITHUB_EXAMPLES,
};
