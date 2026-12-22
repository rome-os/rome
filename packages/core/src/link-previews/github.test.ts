import { describe, expect, it } from "@rstest/core";
import { githubTargetOf, readGithubTarget } from "./github.js";

describe("githubTargetOf", () => {
  it.each([
    ["https://github.com/rome-os/rome", { kind: "repo", owner: "rome-os", repo: "rome" }],
    ["https://www.github.com/rome-os/rome.git", { kind: "repo", owner: "rome-os", repo: "rome" }],
    [
      "https://github.com/rome-os/rome/issues/12",
      { kind: "item", owner: "rome-os", repo: "rome", number: 12, pull: false },
    ],
    [
      "https://github.com/rome-os/rome/pull/3444/files#diff-1",
      { kind: "item", owner: "rome-os", repo: "rome", number: 3444, pull: true },
    ],
    [
      "https://github.com/rome-os/rome/issues/12#issuecomment-99",
      { kind: "item", owner: "rome-os", repo: "rome", number: 12, pull: false },
    ],
    [
      "https://github.com/rome-os/rome/commit/DC92BC1A5",
      { kind: "commit", owner: "rome-os", repo: "rome", sha: "dc92bc1a5" },
    ],
    [
      "https://github.com/rome-os/rome/pull/3444/commits/dc92bc1a55af812503c8b12a7eae9f7edf2957f9",
      {
        kind: "commit",
        owner: "rome-os",
        repo: "rome",
        sha: "dc92bc1a55af812503c8b12a7eae9f7edf2957f9",
      },
    ],
  ])("reads %s", (href, target) => {
    expect(githubTargetOf(href)).toEqual(target);
  });

  it.each([
    "https://example.com/rome-os/rome",
    "https://gist.github.com/rome-os/abc",
    "https://github.com/rome-os",
    "https://github.com/rome-os/rome/blob/main/README.md",
    "https://github.com/rome-os/rome/issues",
    "https://github.com/rome-os/rome/issues/0",
    "https://github.com/rome-os/rome/commit/xyz",
    "https://github.com/-bad/rome",
    "https://github.com:8443/rome-os/rome",
    "ftp://github.com/rome-os/rome",
    "/projects/rome",
    "not a url",
  ])("has nothing for %s", (href) => {
    expect(githubTargetOf(href)).toBeNull();
  });
});

function answer(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
}

const user = { login: "yunfanye", avatar_url: "https://avatars.githubusercontent.com/u/1" };

describe("readGithubTarget", () => {
  const item = { kind: "item", owner: "rome-os", repo: "rome", number: 7, pull: false } as const;
  const pullLink = { ...item, pull: true } as const;
  const issue = { number: 7, title: "Crash", created_at: "2026-12-01T00:00:00Z", user };

  it.each([
    [{ state: "open" }, "github_issue", "open"],
    [{ state: "closed", state_reason: "completed" }, "github_issue", "completed"],
    [{ state: "closed", state_reason: null }, "github_issue", "completed"],
    [{ state: "closed", state_reason: "not_planned" }, "github_issue", "not_planned"],
    [{ state: "closed", state_reason: "duplicate" }, "github_issue", "not_planned"],
    [{ state: "open", draft: false, pull_request: { merged_at: null } }, "github_pull", "open"],
    [{ state: "open", draft: true, pull_request: { merged_at: null } }, "github_pull", "draft"],
    [
      { state: "closed", pull_request: { merged_at: "2026-12-02T00:00:00Z" } },
      "github_pull",
      "merged",
    ],
    [{ state: "closed", pull_request: { merged_at: null } }, "github_pull", "closed"],
  ])("tells %j apart", async (fields, kind, status) => {
    const read = await readGithubTarget(item, "t", answer(200, { ...issue, ...fields }));
    expect(read).toEqual({
      result: "found",
      preview: {
        kind,
        repo: "rome-os/rome",
        number: 7,
        title: "Crash",
        status,
        author: { name: "yunfanye", avatarUrl: user.avatar_url },
        createdAt: "2026-12-01T00:00:00Z",
      },
    });
  });

  it("reads the line counts of a pull request an issues link names after", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return String(input).includes("/pulls/")
        ? Response.json({ number: 7, additions: 2525, deletions: 425, changed_files: 64 })
        : Response.json({ ...issue, state: "open", pull_request: { merged_at: null } });
    }) as typeof fetch;
    const read = await readGithubTarget(item, "t", fetchImpl);
    expect(asked).toEqual([
      "https://api.github.com/repos/rome-os/rome/issues/7",
      "https://api.github.com/repos/rome-os/rome/pulls/7",
      "https://api.github.com/graphql",
    ]);
    expect(read).toMatchObject({
      result: "found",
      preview: { kind: "github_pull", changes: { additions: 2525, deletions: 425 } },
    });
  });

  it("reads a pull link from the pull request's endpoint alone", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return Response.json({
        ...issue,
        state: "closed",
        draft: false,
        merged_at: "2026-12-02T00:00:00Z",
        additions: 4,
        deletions: 0,
      });
    }) as typeof fetch;
    expect(await readGithubTarget(pullLink, "t", fetchImpl)).toEqual({
      result: "found",
      preview: {
        kind: "github_pull",
        repo: "rome-os/rome",
        number: 7,
        title: "Crash",
        status: "merged",
        author: { name: "yunfanye", avatarUrl: user.avatar_url },
        createdAt: "2026-12-01T00:00:00Z",
        changes: { additions: 4, deletions: 0 },
      },
    });
    expect(asked).toEqual(["https://api.github.com/repos/rome-os/rome/pulls/7"]);
  });

  it("reads a pull link from the issue endpoint when the pull endpoint does not have it", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return String(input).includes("/pulls/")
        ? Response.json({}, { status: 404 })
        : Response.json({ ...issue, state: "open" });
    }) as typeof fetch;
    const read = await readGithubTarget(pullLink, "t", fetchImpl);
    expect(read).toMatchObject({ result: "found", preview: { kind: "github_issue" } });
    expect(asked).toEqual([
      "https://api.github.com/repos/rome-os/rome/pulls/7",
      "https://api.github.com/repos/rome-os/rome/issues/7",
    ]);
  });

  it("reads a pull link from the issue endpoint when the token may not read pull requests", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return String(input).includes("/pulls/")
        ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
        : Response.json({ ...issue, state: "open", pull_request: { merged_at: null } });
    }) as typeof fetch;
    const read = await readGithubTarget(pullLink, "t", fetchImpl);
    expect(read).toMatchObject({
      result: "found",
      preview: { kind: "github_pull", status: "open" },
    });
    expect(read.result === "found" && "changes" in read.preview).toBe(false);
    // The pull endpoint is not asked again for counts.
    expect(asked).toEqual([
      "https://api.github.com/repos/rome-os/rome/pulls/7",
      "https://api.github.com/repos/rome-os/rome/issues/7",
      "https://api.github.com/graphql",
    ]);
  });

  it.each([
    ["a 403", 403, {}],
    ["a secondary rate limit", 403, { message: "You have exceeded a secondary rate limit." }],
    ["a 429", 429, {}],
    ["a 500", 500, {}],
  ])("stops a pull link's read at %s, without asking the issue endpoint", async (_, status, body) => {
    const asked: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return Response.json(body, { status });
    }) as typeof fetch;
    expect(await readGithubTarget(pullLink, "t", fetchImpl)).toEqual({ result: "failed", status });
    expect(asked).toEqual(["https://api.github.com/repos/rome-os/rome/pulls/7"]);
  });

  it("stops a pull link's read when GitHub does not answer", async () => {
    let asked = 0;
    const offline = (async () => {
      asked++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await readGithubTarget(pullLink, "t", offline)).toEqual({ result: "failed" });
    expect(asked).toBe(1);
  });

  it("keeps a pull request's card without line counts its own endpoint did not give", async () => {
    for (const pull of [
      () => Response.json({}, { status: 403 }),
      () => Response.json({ additions: "many" }),
    ]) {
      const fetchImpl = (async (input: string | URL | Request) =>
        String(input).includes("/pulls/")
          ? pull()
          : Response.json({
              ...issue,
              state: "closed",
              pull_request: { merged_at: "2026-12-02T00:00:00Z" },
            })) as typeof fetch;
      const read = await readGithubTarget(item, "t", fetchImpl);
      expect(read).toMatchObject({ result: "found", preview: { status: "merged" } });
      expect(read.result === "found" && "changes" in read.preview).toBe(false);
    }
  });

  describe("an open pull request's checks and merge state", () => {
    const states = (mergeStateStatus: string, rollup: string | null, more = {}) => ({
      mergeable: "MERGEABLE",
      mergeStateStatus,
      reviewDecision: null,
      statusCheckRollup: rollup && { state: rollup },
      ...more,
    });
    async function read(standing: () => Response | Promise<Response>, fields = {}) {
      const asked: { url: string; body?: unknown }[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        asked.push(init?.body ? { url, body: JSON.parse(String(init.body)) } : { url });
        return url.endsWith("/graphql")
          ? standing()
          : Response.json({ ...issue, state: "open", additions: 1, deletions: 0, ...fields });
      }) as typeof fetch;
      const found = await readGithubTarget(pullLink, "t", fetchImpl);
      if (found.result !== "found" || found.preview.kind !== "github_pull") throw new Error();
      return { asked, checks: found.preview.checks, merge: found.preview.merge };
    }
    const graphql = (pullRequest: unknown, more = {}) =>
      Response.json({ data: { repository: { pullRequest } }, ...more });

    it.each([
      [states("CLEAN", "SUCCESS"), "passed", "ready"],
      [states("UNSTABLE", "FAILURE"), "failed", "ready"],
      [states("UNSTABLE", "PENDING"), "running", "ready"],
      [states("CLEAN", null), undefined, "ready"],
      [states("DIRTY", "ERROR", { mergeable: "CONFLICTING" }), "failed", "conflicts"],
      [states("BEHIND", "SUCCESS"), "passed", "behind"],
      [states("BLOCKED", "EXPECTED"), "running", "blocked"],
      [
        states("BLOCKED", "SUCCESS", { reviewDecision: "REVIEW_REQUIRED" }),
        "passed",
        "review_required",
      ],
      [
        states("BLOCKED", "SUCCESS", { reviewDecision: "CHANGES_REQUESTED" }),
        "passed",
        "changes_requested",
      ],
      [states("UNKNOWN", "SUCCESS", { mergeable: "UNKNOWN" }), "passed", "checking"],
    ])("reads %j", async (pull, checks, merge) => {
      const found = await read(() => graphql(pull));
      expect(found).toMatchObject({ checks, merge });
      expect(found.asked[1]).toMatchObject({
        url: "https://api.github.com/graphql",
        body: { variables: { owner: "rome-os", repo: "rome", number: 7 } },
      });
    });

    it("never says a draft can merge, but says it has conflicts", async () => {
      const draft = { draft: true };
      const clean = await read(() => graphql(states("CLEAN", "SUCCESS")), draft);
      expect(clean).toMatchObject({ checks: "passed", merge: undefined });
      const dirty = await read(() => graphql(states("DIRTY", null)), draft);
      expect(dirty.merge).toBe("conflicts");
      const unknown = await read(() => graphql(states("UNKNOWN", null)), draft);
      expect(unknown.merge).toBe("checking");
    });

    it("keeps what GitHub answered when the token may not read checks", async () => {
      const errors = [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }];
      const found = await read(() => graphql(states("CLEAN", null), { errors }));
      expect(found).toMatchObject({ checks: undefined, merge: "ready" });
    });

    it.each([
      ["refuses", () => Response.json({}, { status: 403 })],
      ["has no data", () => Response.json({ data: null, errors: [{ message: "x" }] })],
      ["does not answer", () => Promise.reject(new TypeError("fetch failed"))],
    ])("keeps the card when GitHub %s", async (_, respond) => {
      expect(await read(respond)).toMatchObject({ checks: undefined, merge: undefined });
    });
  });

  it("reads a commit with one changed file a page, its first line and its line counts", async () => {
    let asked = "";
    const fetchImpl = (async (input: string | URL | Request) => {
      asked = String(input);
      return Response.json({
        sha: "dc92bc1a55af",
        commit: {
          message: "feat: join\n\nbody",
          author: { name: "Yun", date: "2026-12-16T02:45:03Z" },
        },
        author: null,
        stats: { additions: 12, deletions: 3, total: 15 },
        files: [{ filename: "a.ts" }],
      });
    }) as typeof fetch;
    const read = await readGithubTarget(
      { kind: "commit", owner: "rome-os", repo: "rome", sha: "dc92bc1a5" },
      "t",
      fetchImpl,
    );
    expect(asked).toBe("https://api.github.com/repos/rome-os/rome/commits/dc92bc1a5?per_page=1");
    expect(read).toEqual({
      result: "found",
      preview: {
        kind: "github_commit",
        repo: "rome-os/rome",
        sha: "dc92bc1a55af",
        title: "feat: join",
        author: { name: "Yun", avatarUrl: null },
        committedAt: "2026-12-16T02:45:03Z",
        changes: { additions: 12, deletions: 3 },
      },
    });
  });

  it("reads a commit too large to count from the list that starts at it", async () => {
    const asked: string[] = [];
    let listStatus = 200;
    const fetchImpl = (async (input: string | URL | Request) => {
      asked.push(String(input));
      if (String(input).includes("/commits/")) {
        return Response.json({ message: "this diff is taking too long" }, { status: 422 });
      }
      return Response.json(
        [
          {
            sha: "dc92bc1a55af",
            commit: { message: "big", author: { date: "2026-12-16T00:00:00Z" } },
          },
        ],
        { status: listStatus },
      );
    }) as typeof fetch;
    const target = { kind: "commit", owner: "rome-os", repo: "rome", sha: "dc92bc1a5" } as const;
    const read = await readGithubTarget(target, "t", fetchImpl);
    expect(read).toMatchObject({
      result: "found",
      preview: { kind: "github_commit", title: "big" },
    });
    expect(read.result === "found" && "changes" in read.preview).toBe(false);
    expect(asked).toEqual([
      "https://api.github.com/repos/rome-os/rome/commits/dc92bc1a5?per_page=1",
      "https://api.github.com/repos/rome-os/rome/commits?sha=dc92bc1a5&per_page=1",
    ]);
    // A hash the repository does not have is 422 from the list too.
    listStatus = 422;
    expect(await readGithubTarget(target, "t", fetchImpl)).toEqual({ result: "gone" });
  });

  it("has nothing for a short hash that GitHub read as a branch", async () => {
    const body = {
      sha: "ffff",
      commit: { message: "x", author: { date: "2026-12-16T00:00:00Z" } },
    };
    const target = { kind: "commit", owner: "o", repo: "r", sha: "abcdef1" } as const;
    expect(await readGithubTarget(target, "t", answer(200, body))).toEqual({ result: "gone" });
  });

  it("reads a repository under the name GitHub answers with", async () => {
    const body = {
      full_name: "rome-os/rome",
      description: null,
      private: true,
      stargazers_count: 1121,
      language: "TypeScript",
      owner: { avatar_url: "https://avatars.githubusercontent.com/u/2" },
    };
    const target = { kind: "repo", owner: "Rome-OS", repo: "Rome" } as const;
    expect(await readGithubTarget(target, "t", answer(200, body))).toEqual({
      result: "found",
      preview: {
        kind: "github_repo",
        repo: "rome-os/rome",
        description: null,
        private: true,
        stars: 1121,
        language: "TypeScript",
        ownerAvatarUrl: "https://avatars.githubusercontent.com/u/2",
      },
    });
  });

  it("is gone where the token cannot read, and failed where GitHub did not answer", async () => {
    expect(await readGithubTarget(item, "t", answer(404, {}))).toEqual({ result: "gone" });
    expect(await readGithubTarget(item, "t", answer(403, {}))).toEqual({
      result: "failed",
      status: 403,
    });
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    expect(await readGithubTarget(item, "t", offline)).toEqual({ result: "failed" });
  });
});
