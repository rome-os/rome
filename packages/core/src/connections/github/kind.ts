import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
import { github } from "./api.js";

/** GitHub's grant profile: the authorizing user's identity. `login` and `email`
 *  feed the git committer identity; the summary shows the rest. */
export const githubGrantProfileSchema = z
  .object({
    /** GitHub user id. */
    subject: identityField,
    login: identityField,
    displayName: identityField,
    email: identityField,
    avatarUrl: identityField,
    scopes: scopesField,
  })
  .strict();
export type GithubGrantProfile = z.infer<typeof githubGrantProfileSchema>;

export const githubKind: OAuthKind = {
  grant: "user",
  profile: accountProfile(githubGrantProfileSchema, (profile) => ({
    displayName: profile.displayName,
    handle: profile.login,
    email: profile.email,
    avatarUrl: profile.avatarUrl,
  })),
  serviceId: "github",
  listing: {
    agentSummary:
      "Reads and changes repositories, issues and pull requests. Use `gh` and `git` first, and `github:call` for the rest. When GitHub answers 403 or cannot find a repository, the description of `github:call` says what to do.",
  },
  adapter: github,
  address: "https://api.github.com",
  oldCalls: { "system:call_github": (args) => ({ tool: "call", args }) },
};
