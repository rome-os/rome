// The card the dashboard shows while the pointer rests on a link in a chat
// (docs/domains/chats.md#link-preview). Core decides which links have one and
// what it says. The dashboard draws it and decides nothing.

/** Where an issue or a pull request stands, as GitHub shows it. */
export type GithubItemStatus =
  /** An issue or a pull request that is open. */
  | "open"
  /** A pull request still marked as a draft. */
  | "draft"
  /** A pull request that was merged. */
  | "merged"
  /** A pull request closed without merging. */
  | "closed"
  /** An issue closed as completed. */
  | "completed"
  /** An issue closed as not planned or as a duplicate. */
  | "not_planned";

/** What the CI checks of a pull request's last commit add up to, as GitHub
 *  shows it. A cancelled check counts as failed. */
export type GithubChecks = "passed" | "failed" | "running";

/** Whether GitHub would merge an open pull request, or what stops it. */
export type GithubMergeState =
  /** It can merge. Checks the repository does not require may have failed. */
  | "ready"
  | "conflicts"
  /** The repository requires a review, and one asked for changes. */
  | "changes_requested"
  /** The repository requires an approval it does not have. */
  | "review_required"
  /** The repository requires the base branch's latest commits first. */
  | "behind"
  /** Another rule of the repository stops it, such as a required check. */
  | "blocked"
  /** GitHub is still working it out, as after a push to the base branch. Ask
   *  again in a few seconds. */
  | "checking";

/** Who wrote an issue, a pull request or a commit. */
export interface GithubPerson {
  /** The GitHub login, else the name in the commit. */
  name: string;
  avatarUrl: string | null;
}

/** The lines a pull request or a commit changes, as GitHub counts them. */
export interface GithubChanges {
  additions: number;
  deletions: number;
}

export interface GithubIssuePreview {
  kind: "github_issue" | "github_pull";
  /** `owner/repo`. */
  repo: string;
  number: number;
  title: string;
  status: GithubItemStatus;
  author: GithubPerson | null;
  /** When it was opened, ISO 8601. */
  createdAt: string;
  /** For a pull request, the lines it adds and removes. Absent for an issue,
   *  and when GitHub did not say. */
  changes?: GithubChanges;
  /** For an open or draft pull request. Absent when it has no checks, and when
   *  GitHub did not say. */
  checks?: GithubChecks;
  /** For an open pull request. A draft has it only for `conflicts` and
   *  `checking`. Absent when
   *  GitHub did not say. */
  merge?: GithubMergeState;
}

export interface GithubCommitPreview {
  kind: "github_commit";
  repo: string;
  /** The full commit hash. */
  sha: string;
  /** The first line of the commit message. */
  title: string;
  author: GithubPerson | null;
  /** When it was authored, ISO 8601. */
  committedAt: string;
  /** The lines it adds and removes. Absent when GitHub did not say. */
  changes?: GithubChanges;
}

export interface GithubRepoPreview {
  kind: "github_repo";
  repo: string;
  description: string | null;
  private: boolean;
  stars: number;
  language: string | null;
  ownerAvatarUrl: string | null;
}

export type LinkPreview = GithubIssuePreview | GithubCommitPreview | GithubRepoPreview;

/** `GET /api/link-preview?url=`. Null when the link has no card: a link core
 *  does not preview, or one it cannot read now, such as a private repository
 *  the GitHub connection does not reach, or no GitHub connection at all. */
export interface LinkPreviewResponse {
  preview: LinkPreview | null;
}
