import { describe, expect, it } from "@rstest/core";
import { createLinkPreviews } from "./index.js";

const ISSUE = "https://github.com/rome-os/rome/issues/7";

function issue(state: "open" | "closed") {
  return {
    number: 7,
    title: "Crash",
    state,
    state_reason: state === "closed" ? "completed" : null,
    created_at: "2026-12-01T00:00:00Z",
    user: { login: "eric", avatar_url: null },
  };
}

function github(respond: () => Response) {
  const asked: { url: string; token: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    asked.push({ url: String(input), token: headers.get("authorization") });
    return respond();
  }) as typeof fetch;
  return { asked, fetchImpl };
}

describe("createLinkPreviews", () => {
  it("asks GitHub nothing for a link without a card, or while GitHub is not connected", async () => {
    const { asked, fetchImpl } = github(() => Response.json(issue("open")));
    let token: string | null = null;
    const previews = createLinkPreviews({ readGithubToken: async () => token, fetchImpl });
    token = "t1";
    expect(await previews.read("https://example.com/a")).toBeNull();
    token = null;
    expect(await previews.read(ISSUE)).toBeNull();
    expect(asked).toEqual([]);
  });

  it("reads with the connection's token and keeps an open issue for a minute", async () => {
    let at = 0;
    const { asked, fetchImpl } = github(() => Response.json(issue("open")));
    const previews = createLinkPreviews({
      readGithubToken: async () => "t1",
      fetchImpl,
      now: () => at,
    });
    expect(await previews.read(ISSUE)).toMatchObject({ kind: "github_issue", status: "open" });
    expect(asked).toEqual([
      { url: "https://api.github.com/repos/rome-os/rome/issues/7", token: "Bearer t1" },
    ]);
    at = 59_000;
    await previews.read(`${ISSUE}#issuecomment-1`);
    expect(asked).toHaveLength(1);
    at = 61_000;
    await previews.read(ISSUE);
    expect(asked).toHaveLength(2);
  });

  it("keeps a closed issue for ten minutes", async () => {
    let at = 0;
    const { asked, fetchImpl } = github(() => Response.json(issue("closed")));
    const previews = createLinkPreviews({
      readGithubToken: async () => "t",
      fetchImpl,
      now: () => at,
    });
    await previews.read(ISSUE);
    at = 9 * 60_000;
    await previews.read(ISSUE);
    expect(asked).toHaveLength(1);
  });

  it("keeps a merged pull request without its line counts for a minute only", async () => {
    let at = 0;
    let counts: Response | null = null;
    const merged = {
      ...issue("closed"),
      pull_request: { merged_at: "2026-12-02T00:00:00Z" },
    };
    const { asked, fetchImpl } = github(() => Response.json(merged));
    const previews = createLinkPreviews({
      readGithubToken: async () => "t",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) =>
        String(input).includes("/pulls/") && counts
          ? counts
          : fetchImpl(input, init)) as typeof fetch,
      now: () => at,
    });
    expect(await previews.read(ISSUE)).toMatchObject({ kind: "github_pull", status: "merged" });
    at = 61_000;
    counts = Response.json({ additions: 4, deletions: 1 });
    expect(await previews.read(ISSUE)).toMatchObject({ changes: { additions: 4, deletions: 1 } });
    const read = asked.length;
    at = 61_000 + 9 * 60_000;
    await previews.read(ISSUE);
    expect(asked).toHaveLength(read);
  });

  it("asks again a moment later while GitHub works out whether a pull request can merge", async () => {
    let at = 0;
    let mergeStateStatus = "UNKNOWN";
    const previews = createLinkPreviews({
      readGithubToken: async () => "t",
      fetchImpl: (async (input: string | URL | Request) =>
        String(input).endsWith("/graphql")
          ? Response.json({ data: { repository: { pullRequest: { mergeStateStatus } } } })
          : Response.json({ ...issue("open"), additions: 1, deletions: 0 })) as typeof fetch,
      now: () => at,
    });
    const link = "https://github.com/rome-os/rome/pull/7";
    expect(await previews.read(link)).toMatchObject({ merge: "checking" });
    mergeStateStatus = "DIRTY";
    at = 2_000;
    expect(await previews.read(link)).toMatchObject({ merge: "conflicts" });
    mergeStateStatus = "CLEAN";
    at = 60_000;
    expect(await previews.read(link)).toMatchObject({ merge: "conflicts" });
  });

  it("keeps a commit too large to count for a day, without its line counts", async () => {
    let at = 0;
    const { asked, fetchImpl } = github(() => Response.json({}, { status: 422 }));
    const commit = [
      { sha: "dc92bc1a55af", commit: { message: "big", author: { date: "2026-12-16T00:00:00Z" } } },
    ];
    const previews = createLinkPreviews({
      readGithubToken: async () => "t",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const answer = await fetchImpl(input, init);
        return String(input).includes("/commits?") ? Response.json(commit) : answer;
      }) as typeof fetch,
      now: () => at,
    });
    const link = "https://github.com/rome-os/rome/commit/dc92bc1a5";
    expect(await previews.read(link)).toMatchObject({ kind: "github_commit", title: "big" });
    expect(asked).toHaveLength(2);
    at = 23 * 60 * 60_000;
    await previews.read(link);
    expect(asked).toHaveLength(2);
  });

  it("asks GitHub once for many reads at the same time", async () => {
    const { asked, fetchImpl } = github(() => Response.json(issue("open")));
    const previews = createLinkPreviews({ readGithubToken: async () => "t", fetchImpl });
    const reads = await Promise.all([previews.read(ISSUE), previews.read(ISSUE)]);
    expect(reads[0]).toEqual(reads[1]);
    expect(asked).toHaveLength(1);
  });

  it("does not answer one account with what another read", async () => {
    let token = "t1";
    const { asked, fetchImpl } = github(() => Response.json(issue("open")));
    const previews = createLinkPreviews({ readGithubToken: async () => token, fetchImpl });
    await previews.read(ISSUE);
    token = "t2";
    await previews.read(ISSUE);
    expect(asked.map((ask) => ask.token)).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("keeps a link the token cannot read, and a refusal for a minute", async () => {
    let at = 0;
    let status = 404;
    const { asked, fetchImpl } = github(() => Response.json({}, { status }));
    const previews = createLinkPreviews({
      readGithubToken: async () => "t",
      fetchImpl,
      now: () => at,
    });
    expect(await previews.read(ISSUE)).toBeNull();
    expect(await previews.read(ISSUE)).toBeNull();
    expect(asked).toHaveLength(1);
    status = 429;
    const other = "https://github.com/rome-os/rome/issues/8";
    expect(await previews.read(other)).toBeNull();
    expect(await previews.read(other)).toBeNull();
    expect(asked).toHaveLength(2);
    at = 61_000;
    await previews.read(other);
    expect(asked).toHaveLength(3);
  });

  it("does not keep a read GitHub never answered", async () => {
    let asked = 0;
    const fetchImpl = (async () => {
      asked++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const previews = createLinkPreviews({ readGithubToken: async () => "t", fetchImpl });
    expect(await previews.read(ISSUE)).toBeNull();
    expect(await previews.read(ISSUE)).toBeNull();
    expect(asked).toBe(2);
  });
});
