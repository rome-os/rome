// The card for a link in a chat (docs/domains/chats.md#link-preview). Today
// only links to GitHub have one, read with the GitHub connection's token.

import { createHash } from "node:crypto";
import type { LinkPreview } from "@rome/api-types/link-preview";
import { createLogger } from "../logger.js";
import { githubTargetOf, readGithubTarget, targetKey, type GithubRead } from "./github.js";

const log = createLogger("link-previews");

/** How long an answer is kept: what can still change briefly, what cannot
 *  change for long, and a pull request missing its line counts briefly. A refusal, such as a rate limit or a token GitHub no
 *  longer takes, is kept briefly too; a read with no answer is not kept. */
const KEEP_OPEN_MS = 60_000;
/** For a pull request GitHub is still working out whether it can merge. */
const KEEP_CHECKING_MS = 1_000;
const KEEP_SETTLED_MS = 10 * 60_000;
const KEEP_COMMIT_MS = 24 * 60 * 60_000;
const KEEP_GONE_MS = 5 * 60_000;
/** The most answers kept; the oldest goes first. */
const MAX_KEPT = 500;

export interface LinkPreviews {
  /** The card for `url`, or null when it has none now. */
  read(url: string): Promise<LinkPreview | null>;
}

export interface LinkPreviewOptions {
  /** The GitHub connection's token, null while GitHub is not connected. */
  readGithubToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function keepFor(read: GithubRead): number {
  if (read.result === "gone") return KEEP_GONE_MS;
  if (read.result === "failed") return read.status ? KEEP_OPEN_MS : 0;
  const { preview } = read;
  if (preview.kind === "github_pull" && preview.merge === "checking") return KEEP_CHECKING_MS;
  // A pull request read without its line counts is read again soon. A commit
  // without them is one too large for GitHub to count, which stays so.
  if (preview.kind === "github_pull" && !preview.changes) return KEEP_OPEN_MS;
  if (preview.kind === "github_commit") return KEEP_COMMIT_MS;
  if (preview.kind === "github_repo") return KEEP_SETTLED_MS;
  return preview.status === "open" || preview.status === "draft" ? KEEP_OPEN_MS : KEEP_SETTLED_MS;
}

export function createLinkPreviews(options: LinkPreviewOptions): LinkPreviews {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  // Kept per token, so another GitHub account never sees what the last one read.
  const kept = new Map<string, { until: number; read: GithubRead }>();
  // One request to GitHub for each target, however many ask at once.
  const reading = new Map<string, Promise<GithubRead>>();

  function keep(key: string, read: GithubRead): void {
    const ms = keepFor(read);
    if (ms <= 0) return;
    kept.delete(key);
    kept.set(key, { until: now() + ms, read });
    while (kept.size > MAX_KEPT) {
      const oldest = kept.keys().next().value;
      if (oldest === undefined) break;
      kept.delete(oldest);
    }
  }

  return {
    async read(url) {
      const target = githubTargetOf(url);
      if (!target) return null;
      const token = await options.readGithubToken().catch(() => null);
      if (!token) return null;
      const account = createHash("sha256").update(token).digest("hex").slice(0, 16);
      const key = `${account}:${targetKey(target)}`;
      const hit = kept.get(key);
      if (hit && hit.until > now()) return hit.read.result === "found" ? hit.read.preview : null;
      let pending = reading.get(key);
      if (!pending) {
        pending = readGithubTarget(target, token, fetchImpl).then((read) => {
          if (read.result === "failed") {
            log.warn("GitHub did not answer a link preview", { status: read.status });
          }
          keep(key, read);
          return read;
        });
        reading.set(key, pending);
        const done = () => reading.delete(key);
        pending.then(done, done);
      }
      const read = await pending;
      return read.result === "found" ? read.preview : null;
    },
  };
}
