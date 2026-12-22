// What the GitHub connections say once connected: `github`, the whole account,
// and `github_app`, the repositories Rome's GitHub App is installed on. Hung on
// each provider definition (oauth/oauth-providers.ts).
// Vocabulary: docs/design/connections.md#intro.

import type { ConnectionIntro } from "../intro.js";

export const GITHUB_INTRO: ConnectionIntro = {
  en: 'Ask me about your repositories, such as "sum up my open PRs".',
  "zh-CN": "仓库里的事可以直接问我，比如「汇总一下我还没合并的 PR」。",
};

export const GITHUB_APP_INTRO: ConnectionIntro = {
  en: 'Ask me about the repositories where you installed Rome\'s GitHub App, such as "sum up my open PRs".',
  "zh-CN": "装了 Rome GitHub App 的仓库都可以直接问我，比如「汇总一下我还没合并的 PR」。",
};
