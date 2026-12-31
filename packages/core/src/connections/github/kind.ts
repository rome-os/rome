import type { OAuthKind } from "../oauth/oauth-kind.js";
import { github } from "./api.js";

export const githubKind: OAuthKind = {
  serviceId: "github",
  agentSummary:
    "Reads and changes repositories, issues and pull requests. Use `gh` and `git` first, and `github:call` for the rest. When GitHub answers 403 or cannot find a repository, the description of `github:call` says what to do.",
  adapter: github,
  address: "https://api.github.com",
};
