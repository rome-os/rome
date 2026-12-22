// The instance's half of a GitHub account link: the calls it makes to Rome
// Cloud, with the instance's token, for the link a person opens and to read
// what GitHub said once the browser is back. Contract: rome-cloud
// docs/github-gateway.md, "Account links".

import { getRomeCloudOrigin } from "../instance/rome-cloud-origin.js";
import { romeCloudRequest } from "../instance/rome-cloud-request.js";
import type { GitHubAccount } from "./github-accounts.js";

/** A refusal from Rome Cloud, in words the person can read. */
export class GitHubLinkRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The HTTP status, 0 when nothing answered. */
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubLinkRefused";
  }
}

/** What Rome Cloud read from GitHub for one person of this instance. */
export interface GitHubLinkResult extends GitHubAccount {
  /** This Rome's id for the person, as the link named them. */
  personId: string;
}

export interface GitHubLinkCloud {
  /** GitHub's page where the person approves Rome reading which account is
   *  theirs. `byAccountId`, their Rome Cloud account, alone may finish there;
   *  `returnTo` is this Rome's own origin, where the browser comes back. */
  linkUrl(input: { personId: string; byAccountId?: string; returnTo: string }): Promise<string>;
  /** What a result the browser brought back says, read for this instance alone. */
  read(result: string): Promise<GitHubLinkResult>;
}

function wordsFor(code: string, status: number): string {
  switch (code) {
    case "not_enrolled":
      return "This Rome is not linked to Rome Cloud, so it can't check a GitHub account.";
    case "github_unavailable":
      return "GitHub is unavailable right now. Try again later.";
    case "expired":
      return "That took too long. Connect GitHub again.";
    case "not_yours":
      return "That answer from GitHub was for another Rome. Connect GitHub again here.";
    default:
      return `Rome Cloud answered ${status || "nothing"} (${code}).`;
  }
}

const refuse = (code: string, _message: string | undefined, status: number) =>
  new GitHubLinkRefused(code, wordsFor(code, status), status);

const isString = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A GitHub login: what goes into a commit address and a `gh` argument. */
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function romeCloudGitHubLink(fetchImpl: typeof fetch = globalThis.fetch): GitHubLinkCloud {
  const call = async (path: string, body: Record<string, string>) => {
    const origin = getRomeCloudOrigin();
    if (!origin) throw refuse("not_enrolled", undefined, 0);
    return (await romeCloudRequest(
      { url: new URL(path, origin), method: "POST", body, fetchImpl },
      refuse,
    )) as Record<string, unknown> | null;
  };
  return {
    async linkUrl({ personId, byAccountId, returnTo }) {
      const data = await call("/api/instance/github/link-url", {
        personId,
        returnTo,
        ...(byAccountId ? { byAccountId } : {}),
      });
      if (!isString(data?.url) || !data.url.startsWith("https://github.com/")) {
        throw refuse("invalid_response", undefined, 200);
      }
      return data.url;
    },
    async read(result) {
      const data = await call("/api/instance/github/link-result", { result });
      if (
        !isString(data?.personId) ||
        !isString(data.userId) ||
        !/^\d+$/.test(data.userId) ||
        !isString(data.login) ||
        !GITHUB_LOGIN.test(data.login)
      ) {
        throw refuse("invalid_response", undefined, 200);
      }
      return {
        personId: data.personId,
        userId: data.userId,
        login: data.login,
        name: isString(data.name) ? data.name : null,
        avatarUrl: isString(data.avatarUrl) ? data.avatarUrl : null,
      };
    },
  };
}
