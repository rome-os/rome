import { http, HttpResponse } from "msw";
import type {
  GithubIssuePreview,
  LinkPreview,
  LinkPreviewResponse,
} from "@rome/api-types/link-preview";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const REPO = "example/rome";
const OCTOCAT = "https://avatars.githubusercontent.com/u/583231?v=4";

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function pull(
  number: number,
  title: string,
  status: "open" | "draft" | "merged" | "closed",
  opened: number,
  changes: [number, number],
  standing: Pick<GithubIssuePreview, "checks" | "merge"> = {},
): [string, LinkPreview] {
  return [
    `https://github.com/${REPO}/pull/${number}`,
    {
      kind: "github_pull",
      repo: REPO,
      number,
      title,
      status,
      author: { name: "octocat", avatarUrl: OCTOCAT },
      createdAt: ago(opened),
      changes: { additions: changes[0], deletions: changes[1] },
      ...standing,
    },
  ];
}

const COMMIT = "d37eb0f1c4a9e2b7f3d1a6c8e0b5f9a2d4c7e1b3";

// The cards core would answer for the GitHub links in the mock chats' release
// digest. Any other link has none.
function previews(): Map<string, LinkPreview> {
  return new Map([
    pull(1964, "Concierge header shows the own turn first", "merged", 3 * DAY, [86, 12]),
    pull(1971, "iPad support: split view and health store fixes", "merged", 5 * DAY, [1284, 317]),
    pull(
      1974,
      "Mac app releases on GitHub with the changelog in the note",
      "merged",
      2 * DAY,
      [42, 9],
    ),
    pull(1967, "Rome Cloud notifications on desktop", "merged", 6 * DAY, [512, 48]),
    pull(1961, "Keep the composer draft across reloads", "open", 20 * HOUR, [214, 61], {
      checks: "passed",
      merge: "ready",
    }),
    pull(1930, "Folder picker searches every working folder", "draft", 12 * DAY, [3, 0], {
      checks: "failed",
      merge: "conflicts",
    }),
    [
      `https://github.com/${REPO}/commit/${COMMIT}`,
      {
        kind: "github_commit",
        repo: REPO,
        sha: COMMIT,
        title: "fix(web): show the Concierge's own turn first in the header (#1964)",
        author: { name: "octocat", avatarUrl: OCTOCAT },
        committedAt: ago(2 * DAY),
        changes: { additions: 86, deletions: 12 },
      },
    ],
  ]);
}

export const linkPreviewHandlers = [
  http.get("/api/link-preview", ({ request }) => {
    const url = new URL(request.url).searchParams.get("url") ?? "";
    return HttpResponse.json({
      preview: previews().get(url) ?? null,
    } satisfies LinkPreviewResponse);
  }),
];
