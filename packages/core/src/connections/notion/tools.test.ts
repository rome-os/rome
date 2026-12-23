import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { CredentialRejected } from "../errors.js";
import { NoAnswer } from "../service.js";
import type { ConnectionId } from "../types.js";
import { settled } from "../actor/talker.js";
import { NOTION_DEFAULT_VERSION, notionBlockText, notionPageTitle } from "./api.js";

const ID = "0123456789abcdef0123456789abcdef";
const DASHED = "01234567-89ab-cdef-0123-456789abcdef";
const service = oauthDescriptor("notion").service!;
const account = { connectionId: "notion-1" as ConnectionId, profile: {} };
const run = (tool: "call" | "write", args: Record<string, unknown>) =>
  settled(
    service
      .open(account, { material: { accessToken: "ntn_test" }, expiresAt: "never" })
      .callTool(tool, args),
  );
const textOf = ({ content }: Awaited<ReturnType<typeof run>>) =>
  content.map((block) => block.text).join("");
/** What the tool says when it fails without changing anything. */
const refusal = async (tool: "call" | "write", args: Record<string, unknown>) => {
  const result = await run(tool, args);
  expect(result.isError, JSON.stringify(args)).toBe(true);
  return textOf(result);
};
/** Whether `call` sends a call, or why not. */
const check = async (args: Record<string, unknown>) => {
  // A database's columns, for an edit that is checked against them first.
  const fetch = rs.fn(async () => Response.json({ properties: {} }));
  rs.stubGlobal("fetch", fetch);
  const result = await run("call", args);
  if (!result.isError) return "sent";
  expect(fetch, JSON.stringify(args)).not.toHaveBeenCalled();
  return textOf(result).startsWith("notion_approval_required: ") ? "approval" : "refused";
};

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Notion call allowlist", () => {
  it("allows the listed reads and ordinary edits", async () => {
    for (const [method, path] of [
      ["POST", "/v1/search"],
      ["GET", "/v1/users"],
      ["GET", "/v1/users/me"],
      ["GET", `/v1/users/${ID}`],
      ["GET", `/v1/pages/${DASHED}`],
      ["GET", `/v1/pages/${ID}/properties/%3AUPp`],
      ["GET", `/v1/blocks/${ID}`],
      ["GET", `/v1/blocks/${ID}/children`],
      ["GET", `/v1/databases/${ID}`],
      ["POST", `/v1/databases/${ID}/query`],
      ["GET", `/v1/data_sources/${ID}`],
      ["POST", `/v1/data_sources/${ID}/query`],
      ["GET", "/v1/comments"],
      ["POST", "/v1/pages"],
      ["PATCH", `/v1/pages/${ID}`],
      ["PATCH", `/v1/blocks/${ID}/children`],
      ["PATCH", `/v1/blocks/${ID}`],
    ] as const) {
      expect(await check({ method, path }), `${method} ${path}`).toBe("sent");
    }
    expect(
      await check({ method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: false } }),
    ).toBe("sent");
  });

  it("sends deletes, trash, erase and comments to the approved write", async () => {
    for (const input of [
      { method: "DELETE", path: `/v1/blocks/${ID}` },
      { method: "POST", path: "/v1/comments", body: { rich_text: [] } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: true } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { archived: true } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { is_archived: "yes" } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { erase_content: true } },
      { method: "PATCH", path: `/v1/blocks/${ID}`, body: { archived: true } },
    ]) {
      expect(await check(input), JSON.stringify(input)).toBe("approval");
    }
  });

  it("refuses other endpoints, methods, hosts, headers and query keys", async () => {
    for (const input of [
      { path: "/v1/file_uploads" },
      { method: "POST", path: `/v1/pages/${ID}/move` },
      { method: "POST", path: "/v1/data_sources" },
      { method: "POST", path: "/v1/views" },
      { method: "PUT", path: `/v1/pages/${ID}` },
      { path: `/v1/pages/${ID}/properties/..` },
      { path: `/v1/pages/${ID}/properties/%2e%2e` },
      { path: `/v1/pages/${ID}/properties/a%2Fb` },
      { path: `/v1/pages/${ID}/../users` },
      { path: "/v1/pages/not-an-id" },
      { path: `/v1/pages/${ID}?x=1` },
      { path: "/v2/search", method: "POST" },
      { path: "//evil.com/v1/search", method: "POST" },
      { path: `/v1/pages/${ID}`, host: "evil.com" },
      { path: `/v1/pages/${ID}`, headers: { Authorization: "Bearer other" } },
      { path: `/v1/pages/${ID}`, headers: { "Notion-Version": "latest" } },
      { path: `/v1/pages/${ID}`, query: { access_token: "x" } },
      { path: `/v1/pages/${ID}`, body: { a: 1 } },
    ]) {
      expect(await check(input), JSON.stringify(input)).toBe("refused");
    }
  });
});

const DATABASE = {
  object: "database",
  title: [{ plain_text: "Tasks" }],
  properties: {
    Name: { id: "title", type: "title", title: {} },
    Estimate: { id: "%3AUPp", type: "rich_text", rich_text: {} },
    Priority: {
      id: "prio",
      type: "select",
      select: {
        options: [
          { id: "o1", name: "High" },
          { id: "o2", name: "Low" },
        ],
      },
    },
    Project: { id: "rel", type: "relation", relation: { database_id: ID } },
  },
};

describe("Notion databases", () => {
  const edit = (path: string, body: unknown, headers?: Record<string, string>) =>
    run("call", { method: "PATCH", path, body, ...(headers ? { headers } : {}) });
  const answering = (...answers: unknown[]) => {
    const fetch = rs.fn();
    for (const answer of answers) fetch.mockResolvedValueOnce(Response.json(answer));
    rs.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("creates and edits a database, but never moves or trashes one", async () => {
    const database = `/v1/databases/${ID}`;
    const source = `/v1/data_sources/${ID}`;
    expect(await check({ method: "POST", path: "/v1/databases", body: { parent: {} } })).toBe(
      "sent",
    );
    for (const path of [database, source]) {
      expect(await check({ method: "PATCH", path, body: { title: [], properties: {} } })).toBe(
        "sent",
      );
      expect(await check({ method: "PATCH", path, body: { parent: {} } })).toBe("refused");
    }
    expect(await check({ method: "PATCH", path: database, body: { in_trash: true } })).toBe(
      "approval",
    );
    expect(await check({ method: "PATCH", path: source, body: { in_trash: true } })).toBe(
      "refused",
    );
  });

  it("sends column changes that keep every value", async () => {
    for (const properties of [
      { Due: { date: {} } },
      { Estimate: { name: "Hours" } },
      { ":UPp": { description: "In hours" } },
      { Estimate: { type: "rich_text", rich_text: {} } },
      { Priority: { select: {} } },
      { Priority: { select: { options: [{ id: "o1" }, { name: " low " }, { name: "New" }] } } },
    ]) {
      const fetch = answering(DATABASE, DATABASE);
      await edit(`/v1/databases/${ID}`, { properties });
      expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "PATCH"]);
      expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ properties });
    }
  });

  it("sends nothing when a column change can lose values", async () => {
    for (const [properties, reason] of [
      [{ Estimate: null }, 'removes the column "Estimate"'],
      [{ "%3AUPp": null }, 'removes the column "Estimate"'],
      [{ Gone: null }, 'removes the column "Gone"'],
      [{ Estimate: { number: {} } }, 'changes the type of the column "Estimate"'],
      [{ ":UPp": { type: "number" } }, 'changes the type of the column "Estimate"'],
      [{ " estimate": { number: {} } }, 'changes the type of the column "Estimate"'],
      [{ Priority: { select: { options: [{ name: "High" }] } } }, "(Low)"],
      [{ Priority: { select: { options: [] } } }, "(High, Low)"],
      [{ Priority: { select: { options: [{ id: "o1", name: "Low" }] } } }, "(High, Low)"],
      [{ Project: { relation: { database_id: DASHED } } }, "relation column"],
      [{ Due: { date: {} }, Estimate: null }, 'removes the column "Estimate"'],
    ] as const) {
      const fetch = answering(DATABASE);
      const error = await refusal("call", {
        method: "PATCH",
        path: `/v1/databases/${ID}`,
        body: { properties },
      });
      expect(error).toMatch(/^notion_approval_required: .*change_columns.*Nothing was changed\.$/);
      expect(error).toContain(reason);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("points a newer version's database at its data sources, and passes on a failed read", async () => {
    const version = { "Notion-Version": "2025-09-03" };
    const body = { properties: { Due: { date: {} } } };
    let fetch = answering({ object: "database", data_sources: [] });
    expect(textOf(await edit(`/v1/databases/${ID}`, body, version))).toContain("/v1/data_sources/");
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch = rs.fn().mockResolvedValue(Response.json({ message: "no" }, { status: 404 }));
    rs.stubGlobal("fetch", fetch);
    expect(await edit(`/v1/data_sources/${ID}`, body, version)).toMatchObject({
      isError: true,
      content: [{ text: "Notion returned HTTP 404: no" }],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].headers.get("Notion-Version")).toBe("2025-09-03");
  });

  const approved = {
    operation: "change_columns",
    target: "data_source",
    targetId: ID,
    title: "Tasks",
  };

  it("makes the approved column changes", async () => {
    const fetch = answering(DATABASE, DATABASE);
    await run("write", {
      ...approved,
      changes: [
        { column: "Project", type: "relation", change: "remove" },
        { column: "Estimate", type: "rich_text", change: "convert", to: { number: {} } },
        { column: "Priority", type: "select", change: "remove_options", options: ["Low"] },
      ],
    });
    const [url, init] = fetch.mock.calls[1];
    expect([init.method, url.pathname]).toEqual(["PATCH", `/v1/data_sources/${ID}`]);
    expect(init.headers.get("Notion-Version")).toBe("2025-09-03");
    expect(JSON.parse(init.body)).toEqual({
      properties: {
        Project: null,
        Estimate: { number: {} },
        Priority: { select: { options: [{ id: "o1" }] } },
      },
    });
  });

  it("changes nothing when the database is not what the card showed", async () => {
    const remove = { column: "Estimate", type: "rich_text", change: "remove" };
    for (const input of [
      { ...approved, title: "Other", changes: [remove] },
      { ...approved, changes: [{ ...remove, type: "number" }] },
      { ...approved, changes: [remove, { ...remove, column: "Gone" }] },
      {
        ...approved,
        changes: [
          { column: "Priority", type: "select", change: "remove_options", options: ["Mid"] },
        ],
      },
      {
        ...approved,
        changes: [
          {
            column: "Priority",
            type: "select",
            change: "convert",
            to: { select: { options: [] } },
          },
        ],
      },
    ]) {
      const fetch = answering(DATABASE);
      expect(await refusal("write", input)).toMatch(/Nothing was changed\. .*needs a new one\.$/);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    for (const changes of [
      [],
      [remove, remove],
      [{ ...remove, change: "convert", to: { number: {}, name: "X" } }],
    ]) {
      const fetch = answering();
      await refusal("write", { ...approved, changes });
      expect(fetch).not.toHaveBeenCalled();
    }
  });
});

describe("Notion tools", () => {
  it("calls Notion with the grant, the chosen version and only allowed query keys", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ results: [] }));
    rs.stubGlobal("fetch", fetch);
    await run("call", {
      method: "GET",
      path: `/v1/blocks/${ID}/children`,
      query: { page_size: 10, start_cursor: "abc&access_token=evil" },
      headers: { "Notion-Version": "2025-09-03" },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url.origin).toBe("https://api.notion.com");
    expect(url.searchParams.get("start_cursor")).toBe("abc&access_token=evil");
    expect(url.searchParams.has("access_token")).toBe(false);
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init.headers.get("Authorization")).toBe("Bearer ntn_test");
    expect(init.headers.get("Notion-Version")).toBe("2025-09-03");
  });

  it("defaults the version and refuses an approval-gated call before fetch", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({}));
    rs.stubGlobal("fetch", fetch);
    await run("call", { method: "POST", path: "/v1/search" });
    expect(fetch.mock.calls[0][1].headers.get("Notion-Version")).toBe(NOTION_DEFAULT_VERSION);
    fetch.mockClear();
    for (const input of [
      { method: "DELETE", path: `/v1/blocks/${ID}` },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: true } },
      { method: "POST", path: "/v1/comments", body: {} },
    ]) {
      await refusal("call", input);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a refused token as a credential fault so Rome renews it", async () => {
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response("{}", { status: 401 })));
    await expect(run("call", { method: "POST", path: "/v1/search" })).rejects.toBeInstanceOf(
      CredentialRejected,
    );
  });

  it("trashes only the block whose text still matches the approval", async () => {
    const block = {
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: [{ plain_text: "Old " }, { plain_text: "plan" }] },
    };
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json(block))
      .mockResolvedValueOnce(Response.json({ ...block, in_trash: true }));
    rs.stubGlobal("fetch", fetch);
    const trash = { operation: "trash", blockId: ID, text: "Old plan" };
    await run("write", trash);
    expect(fetch.mock.calls.map(([url, init]) => [init.method, url.pathname])).toEqual([
      ["GET", `/v1/blocks/${ID}`],
      ["DELETE", `/v1/blocks/${ID}`],
    ]);

    fetch.mockReset().mockResolvedValueOnce(Response.json(block));
    expect(await refusal("write", { ...trash, text: "Another block" })).toContain(
      "changed since the approval",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("trashes a block whose text runs past one 2000-character text object", async () => {
    const long = ["a".repeat(1500), "b".repeat(1500)];
    const block = {
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: long.map((plain_text) => ({ plain_text })) },
    };
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json(block))
      .mockResolvedValueOnce(Response.json({ ...block, in_trash: true }));
    rs.stubGlobal("fetch", fetch);
    const trash = {
      operation: "trash",
      blockId: ID,
      text: long.join(""),
    };
    await run("write", trash);
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "DELETE"]);

    // Past the most a block can hold, the change is refused before Notion is asked.
    fetch.mockClear();
    await refusal("write", { ...trash, text: "a".repeat(200_001) });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ends a read when the account is closed, and sends no change after its check", async () => {
    const calls = [
      ["call", { path: `/v1/pages/${ID}` }],
      ["write", { operation: "trash", blockId: ID, text: "" }],
    ] as const;
    for (const [tool, args] of calls) {
      const session = service.open(account, {
        material: { accessToken: "ntn_test" },
        expiresAt: "never",
      });
      const sent: RequestInit[] = [];
      rs.stubGlobal("fetch", (_url: URL, init: RequestInit) => {
        sent.push(init);
        void settled(session.close);
        return new Promise(() => {});
      });
      const result = await settled(session.callTool(tool, args));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/disconnected.*Try again\. Nothing was changed\./);
      expect(sent.map(({ method }) => method)).toEqual(["GET"]);
      expect(sent[0].signal?.aborted).toBe(true);
    }
  });

  it("finishes a change that was sent before the account is closed", async () => {
    const session = service.open(account, {
      material: { accessToken: "ntn_test" },
      expiresAt: "never",
    });
    rs.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
      if (init.method === "GET")
        return Response.json({ type: "paragraph", paragraph: { rich_text: [] } });
      await settled(session.close);
      expect(init.signal?.aborted).toBe(false);
      return Response.json({ object: "block" });
    });
    const trash = { operation: "trash", blockId: ID, text: "" };
    expect((await settled(session.callTool("write", trash))).isError).toBeUndefined();
  });

  it("comments only on the page whose title matches, as plain text", async () => {
    const page = {
      object: "page",
      properties: { Name: { type: "title", title: [{ plain_text: "Roadmap" }] } },
    };
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json({ object: "comment" }));
    rs.stubGlobal("fetch", fetch);
    await run("write", {
      operation: "comment",
      pageId: ID,
      pageTitle: "Roadmap",
      comment: "Looks good",
    });
    const [url, init] = fetch.mock.calls[1];
    expect(url.pathname).toBe("/v1/comments");
    expect(JSON.parse(init.body)).toEqual({
      parent: { page_id: ID },
      rich_text: [{ type: "text", text: { content: "Looks good" } }],
    });

    fetch.mockReset().mockResolvedValueOnce(Response.json(page));
    expect(
      await refusal("write", {
        operation: "comment",
        pageId: ID,
        pageTitle: "Budget",
        comment: "Looks good",
      }),
    ).toContain("changed since the approval");
  });

  it("keeps a call that changed nothing apart from one whose outcome is unknown", async () => {
    const down = new TypeError("fetch failed", {
      cause: Object.assign(new Error("no such host"), { code: "ENOTFOUND" }),
    });
    const slow = new DOMException("timed out", "TimeoutError");
    const block = { type: "paragraph", paragraph: { rich_text: [{ plain_text: "Old plan" }] } };
    const trash = { operation: "trash", blockId: ID, text: "Old plan" };
    const answering = (...answers: (object | Error)[]) => {
      const fetch = rs.fn();
      for (const answer of answers)
        if (answer instanceof Error) fetch.mockRejectedValueOnce(answer);
        else fetch.mockResolvedValueOnce(Response.json(answer));
      rs.stubGlobal("fetch", fetch);
      return fetch;
    };

    // A read, alone or before a change, leaves no doubt.
    answering(slow);
    expect(await refusal("call", { path: `/v1/pages/${ID}` })).toContain("did not answer");
    let fetch = answering(slow);
    expect(await refusal("write", trash)).toMatch(
      /did not answer.*Nothing was changed\. .*needs a new one\.$/,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    answering(block, down);
    expect(await refusal("write", trash)).toMatch(
      /not sent.*Nothing was changed\. .*needs a new one\.$/,
    );
    // An answer Rome can't read stops the change that waits on it.
    fetch = answering({ title: [], properties: { Estimate: null } });
    const columns = { method: "PATCH", path: `/v1/databases/${ID}`, body: { properties: {} } };
    expect(await refusal("call", columns)).toMatch(
      /could not read.*Try again\. Nothing was changed\.$/,
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch = answering(block, slow);
    await expect(run("write", trash)).rejects.toBeInstanceOf(NoAnswer);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the connection a saved write named, and drops it from the arguments", () => {
    const { oldCalls } = oauthDescriptor("notion");
    const args = { operation: "trash", blockId: ID, text: "Old plan" };
    expect(oldCalls?.["core:notion_write"]({ connectionId: "notion-1", ...args })).toEqual({
      tool: "write",
      connection: "notion-1",
      args,
    });
  });

  it("refuses unknown tools and write fields", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const input of [
      { operation: "trash", blockId: "not-an-id", text: "" },
      { operation: "reply", discussionId: ID, comment: "" },
      { operation: "reply", discussionId: ID, comment: "x".repeat(2001) },
      { operation: "comment", pageId: ID, pageTitle: "", comment: "x", cc: 1 },
      { operation: "erase", pageId: ID },
    ]) {
      await refusal("write", input);
    }
    expect(textOf(await run("token" as never, {}))).toContain("no tool");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Notion text a guardian recognizes", () => {
  it("reads child page titles, text blocks and page title properties", () => {
    expect(notionBlockText({ type: "child_page", child_page: { title: "Plan" } })).toBe("Plan");
    expect(notionBlockText({ type: "to_do", to_do: { rich_text: [{ plain_text: "Ship" }] } })).toBe(
      "Ship",
    );
    expect(notionBlockText({ type: "image", image: {} })).toBe("");
    expect(
      notionPageTitle({ properties: { Title: { type: "title", title: [{ plain_text: "A" }] } } }),
    ).toBe("A");
    expect(notionPageTitle({})).toBe("");
  });
});

describe("the approval card of a Notion change", () => {
  const { approval } = service.tools(account).find(({ name }) => name === "write")!.rome!;
  const card = (args: Record<string, unknown>) => approval!.card(args, "Acme");

  it("shows the exact change", () => {
    expect(card({ operation: "trash", blockId: ID, text: "Old plan" })).toMatchObject({
      title: "Move to Notion trash",
      fields: [
        { label: "Title or text", value: "Old plan" },
        { label: "Page or block ID", value: ID },
      ],
    });
    expect(
      card({ operation: "comment", pageId: ID, pageTitle: "Roadmap", comment: "Shipped." }),
    ).toMatchObject({
      title: "Post a Notion comment",
      fields: [
        { label: "Page", value: "Roadmap" },
        { label: "Page ID", value: ID },
        { label: "Comment", value: "Shipped." },
      ],
    });
    expect(card({ operation: "reply", discussionId: ID, comment: "Yes." })).toMatchObject({
      title: "Reply to a Notion discussion",
    });
    expect(
      card({
        operation: "change_columns",
        target: "database",
        targetId: ID,
        title: "Tasks",
        changes: [
          { column: "Estimate", type: "rich_text", change: "convert", to: { number: {} } },
          { column: "Owner", type: "people", change: "remove" },
          { column: "Priority", type: "select", change: "remove_options", options: ["Low"] },
        ],
      }),
    ).toMatchObject({
      title: "Change Notion database columns",
      fields: [
        { label: "Database", value: "Tasks" },
        { label: "Database ID", value: ID },
        {
          label: 'Column "Estimate"',
          value: expect.stringContaining('rich_text column to {"number":{}}'),
        },
        { label: 'Column "Owner"', value: expect.stringContaining("Remove this people column") },
        { label: 'Column "Priority"', value: expect.stringContaining("Low") },
      ],
    });
  });

  it("says that a change it would refuse does nothing", () => {
    const remove = { column: "Estimate", type: "number", change: "remove" };
    expect(
      card({
        operation: "change_columns",
        target: "database",
        targetId: ID,
        title: "Tasks",
        changes: [remove, remove],
      }),
    ).toEqual({ title: "Change Notion", summary: "Invalid request; nothing will change." });
  });
});
