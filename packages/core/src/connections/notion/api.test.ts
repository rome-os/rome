import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { CredentialRejected } from "../errors.js";
import {
  checkNotionCall,
  createNotionActor,
  NotionApprovalNeeded,
  NotionPrecheckFailed,
  NOTION_DEFAULT_VERSION,
  notionBlockText,
  notionCallSchema,
  notionPageTitle,
} from "./api.js";
import { acting } from "../test-fixtures.js";

const ID = "0123456789abcdef0123456789abcdef";
const DASHED = "01234567-89ab-cdef-0123-456789abcdef";
const actor = () =>
  acting(createNotionActor({ material: { accessToken: "ntn_test" }, expiresAt: "never" }));
const check = (input: Record<string, unknown>) => {
  const parsed = notionCallSchema.safeParse({ method: "GET", ...input });
  return parsed.success ? checkNotionCall(parsed.data) : { ok: false, reason: "invalid" };
};

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Notion call allowlist", () => {
  it("allows the listed reads and ordinary edits", () => {
    for (const [method, path, kind] of [
      ["POST", "/v1/search", "read"],
      ["GET", "/v1/users", "read"],
      ["GET", "/v1/users/me", "read"],
      ["GET", `/v1/users/${ID}`, "read"],
      ["GET", `/v1/pages/${DASHED}`, "read"],
      ["GET", `/v1/pages/${ID}/properties/%3AUPp`, "read"],
      ["GET", `/v1/blocks/${ID}`, "read"],
      ["GET", `/v1/blocks/${ID}/children`, "read"],
      ["GET", `/v1/databases/${ID}`, "read"],
      ["POST", `/v1/databases/${ID}/query`, "read"],
      ["GET", `/v1/data_sources/${ID}`, "read"],
      ["POST", `/v1/data_sources/${ID}/query`, "read"],
      ["GET", "/v1/comments", "read"],
      ["POST", "/v1/pages", "edit"],
      ["PATCH", `/v1/pages/${ID}`, "edit"],
      ["PATCH", `/v1/blocks/${ID}/children`, "edit"],
      ["PATCH", `/v1/blocks/${ID}`, "edit"],
    ] as const) {
      expect(check({ method, path }), `${method} ${path}`).toEqual({ ok: true, kind });
    }
    expect(check({ method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: false } })).toEqual({
      ok: true,
      kind: "edit",
    });
  });

  it("sends deletes, trash, erase and comments to the approved write", () => {
    for (const input of [
      { method: "DELETE", path: `/v1/blocks/${ID}` },
      { method: "POST", path: "/v1/comments", body: { rich_text: [] } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: true } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { archived: true } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { is_archived: "yes" } },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { erase_content: true } },
      { method: "PATCH", path: `/v1/blocks/${ID}`, body: { archived: true } },
    ]) {
      expect(check(input), JSON.stringify(input)).toEqual({
        ok: false,
        reason: "approval_required",
      });
    }
  });

  it("refuses other endpoints, methods, hosts, headers and query keys", () => {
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
      expect(check(input).ok, JSON.stringify(input)).toBe(false);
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
    actor().invoke({ operation: "call", input: { method: "PATCH", path, body, headers } });
  const answering = (...answers: unknown[]) => {
    const fetch = rs.fn();
    for (const answer of answers) fetch.mockResolvedValueOnce(Response.json(answer));
    rs.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("creates and edits a database, but never moves or trashes one", () => {
    const database = `/v1/databases/${ID}`;
    const source = `/v1/data_sources/${ID}`;
    const edits = { ok: true, kind: "edit" };
    expect(check({ method: "POST", path: "/v1/databases", body: { parent: {} } })).toEqual(edits);
    for (const path of [database, source]) {
      expect(check({ method: "PATCH", path, body: { title: [], properties: {} } })).toEqual(edits);
      expect(check({ method: "PATCH", path, body: { parent: {} } })).toMatchObject({
        reason: "not_allowed",
      });
    }
    expect(check({ method: "PATCH", path: database, body: { in_trash: true } })).toMatchObject({
      reason: "approval_required",
    });
    expect(check({ method: "PATCH", path: source, body: { in_trash: true } }).ok).toBe(false);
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
      const error = await edit(`/v1/databases/${ID}`, { properties }).catch((e: unknown) => e);
      expect(error, JSON.stringify(properties)).toBeInstanceOf(NotionApprovalNeeded);
      expect((error as Error).message).toContain(reason);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("points a newer version's database at its data sources, and passes on a failed read", async () => {
    const version = { "Notion-Version": "2025-09-03" };
    const body = { properties: { Due: { date: {} } } };
    let fetch = answering({ object: "database", data_sources: [] });
    await expect(edit(`/v1/databases/${ID}`, body, version)).rejects.toThrow("/v1/data_sources/");
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch = rs.fn().mockResolvedValue(Response.json({ message: "no" }, { status: 404 }));
    rs.stubGlobal("fetch", fetch);
    expect(await edit(`/v1/data_sources/${ID}`, body, version)).toMatchObject({ status: 404 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].headers["Notion-Version"]).toBe("2025-09-03");
  });

  const approved = {
    operation: "change_columns",
    connectionId: "notion-1",
    target: "data_source",
    targetId: ID,
    title: "Tasks",
  };

  it("makes the approved column changes", async () => {
    const fetch = answering(DATABASE, DATABASE);
    await actor().invoke({
      operation: "write",
      input: {
        ...approved,
        changes: [
          { column: "Project", type: "relation", change: "remove" },
          { column: "Estimate", type: "rich_text", change: "convert", to: { number: {} } },
          { column: "Priority", type: "select", change: "remove_options", options: ["Low"] },
        ],
      },
    });
    const [url, init] = fetch.mock.calls[1];
    expect([init.method, url.pathname]).toEqual(["PATCH", `/v1/data_sources/${ID}`]);
    expect(init.headers["Notion-Version"]).toBe("2025-09-03");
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
      await expect(actor().invoke({ operation: "write", input })).rejects.toBeInstanceOf(
        NotionPrecheckFailed,
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    for (const changes of [
      [],
      [remove, remove],
      [{ ...remove, change: "convert", to: { number: {}, name: "X" } }],
    ]) {
      const fetch = answering();
      await expect(
        actor().invoke({ operation: "write", input: { ...approved, changes } }),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    }
  });
});

describe("Notion Actor", () => {
  it("calls Notion with the grant, the chosen version and only allowed query keys", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ results: [] }));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({
      operation: "call",
      input: {
        method: "GET",
        path: `/v1/blocks/${ID}/children`,
        query: { page_size: 10, start_cursor: "abc&access_token=evil" },
        headers: { "Notion-Version": "2025-09-03" },
      },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url.origin).toBe("https://api.notion.com");
    expect(url.searchParams.get("start_cursor")).toBe("abc&access_token=evil");
    expect(url.searchParams.has("access_token")).toBe(false);
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { Authorization: "Bearer ntn_test", "Notion-Version": "2025-09-03" },
    });
  });

  it("defaults the version and refuses an approval-gated call before fetch", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({}));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({ operation: "call", input: { method: "POST", path: "/v1/search" } });
    expect(fetch.mock.calls[0][1].headers["Notion-Version"]).toBe(NOTION_DEFAULT_VERSION);
    fetch.mockClear();
    for (const input of [
      { method: "DELETE", path: `/v1/blocks/${ID}` },
      { method: "PATCH", path: `/v1/pages/${ID}`, body: { in_trash: true } },
      { method: "POST", path: "/v1/comments", body: {} },
    ]) {
      await expect(actor().invoke({ operation: "call", input })).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a refused token as a credential fault so Rome renews it", async () => {
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(new Response("{}", { status: 401 })));
    await expect(
      actor().invoke({ operation: "call", input: { method: "POST", path: "/v1/search" } }),
    ).rejects.toBeInstanceOf(CredentialRejected);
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
    const trash = { operation: "trash", connectionId: "notion-1", blockId: ID, text: "Old plan" };
    await actor().invoke({ operation: "write", input: trash });
    expect(fetch.mock.calls.map(([url, init]) => [init.method, url.pathname])).toEqual([
      ["GET", `/v1/blocks/${ID}`],
      ["DELETE", `/v1/blocks/${ID}`],
    ]);

    fetch.mockReset().mockResolvedValueOnce(Response.json(block));
    await expect(
      actor().invoke({ operation: "write", input: { ...trash, text: "Another block" } }),
    ).rejects.toThrow("changed since the approval");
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
      connectionId: "notion-1",
      blockId: ID,
      text: long.join(""),
    };
    await actor().invoke({ operation: "write", input: trash });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "DELETE"]);

    // Past the most a block can hold, the change is refused before Notion is asked.
    fetch.mockClear();
    await expect(
      actor().invoke({ operation: "write", input: { ...trash, text: "a".repeat(200_001) } }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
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
    await actor().invoke({
      operation: "write",
      input: {
        operation: "comment",
        connectionId: "notion-1",
        pageId: ID,
        pageTitle: "Roadmap",
        comment: "Looks good",
      },
    });
    const [url, init] = fetch.mock.calls[1];
    expect(url.pathname).toBe("/v1/comments");
    expect(JSON.parse(init.body)).toEqual({
      parent: { page_id: ID },
      rich_text: [{ type: "text", text: { content: "Looks good" } }],
    });

    fetch.mockReset().mockResolvedValueOnce(Response.json(page));
    await expect(
      actor().invoke({
        operation: "write",
        input: {
          operation: "comment",
          connectionId: "notion-1",
          pageId: ID,
          pageTitle: "Budget",
          comment: "Looks good",
        },
      }),
    ).rejects.toThrow("changed since the approval");
  });

  it("refuses unknown operations and write fields", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const input of [
      { operation: "trash", connectionId: "n", blockId: "not-an-id", text: "" },
      { operation: "reply", connectionId: "n", discussionId: ID, comment: "" },
      { operation: "reply", connectionId: "n", discussionId: ID, comment: "x".repeat(2001) },
      { operation: "comment", connectionId: "n", pageId: ID, pageTitle: "", comment: "x", cc: 1 },
      { operation: "erase", connectionId: "n", pageId: ID },
    ]) {
      await expect(actor().invoke({ operation: "write", input })).rejects.toThrow();
    }
    await expect(actor().invoke({ operation: "token", input: {} })).rejects.toThrow();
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
