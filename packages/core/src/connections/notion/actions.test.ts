import { describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { withForwardedApprovalId } from "../approved-send.js";
import { CredentialRejected } from "../errors.js";
import type { ConnectionRegistry } from "../registry.js";
import { parseConnectionRequired } from "../connection-required.js";
import { NOTION_CALL_ACTION, NOTION_WRITE_ACTION, NOTION_TOOLS } from "./actions.js";
import { NotionApprovalNeeded, NotionPrecheckFailed } from "./api.js";
import { registerConnectionTools } from "../tool.js";

const ID = "0123456789abcdef0123456789abcdef";
const trash = { operation: "trash", connectionId: "notion-1", blockId: ID, text: "Old plan" };
const comment = {
  operation: "comment",
  connectionId: "notion-1",
  pageId: ID,
  pageTitle: "Roadmap",
  comment: "Shipped.",
};

function harness(entries?: unknown[], claim = async () => true) {
  const invoke = rs.fn().mockResolvedValue({ status: 200, data: { object: "page" }, headers: {} });
  const actions = new ActionRegistryImpl();
  registerConnectionTools(
    actions,
    NOTION_TOOLS,
    {
      find: () => entries ?? [{ id: "notion-1", state: () => "working", act: { invoke } }],
    } as unknown as ConnectionRegistry,
    { claimApproval: claim },
  );
  return { actions, invoke };
}
const call = (actions: ActionRegistryImpl, args: Record<string, unknown>) =>
  actions.get(NOTION_CALL_ACTION)!.execute(args);

describe("Notion actions", () => {
  it("reads and edits without approval, and returns the connection", async () => {
    const { actions, invoke } = harness();
    expect(actions.get(NOTION_CALL_ACTION)!.config.requiresApproval).toBeFalsy();
    expect(await call(actions, { path: "/v1/search", method: "POST", body: {} })).toMatchObject({
      status: "ok",
      data: { status: 200, connectionId: "notion-1" },
    });
    expect(
      await call(actions, { path: `/v1/pages/${ID}`, method: "PATCH", body: { properties: {} } }),
    ).toMatchObject({ status: "ok" });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("points trash, erase and comments at the approved write without calling Notion", async () => {
    const { actions, invoke } = harness();
    for (const args of [
      { path: `/v1/blocks/${ID}`, method: "DELETE" },
      { path: `/v1/pages/${ID}`, method: "PATCH", body: { in_trash: true } },
      { path: `/v1/pages/${ID}`, method: "PATCH", body: { erase_content: true } },
      { path: "/v1/comments", method: "POST", body: { rich_text: [] } },
    ]) {
      expect(await call(actions, args)).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^notion_approval_required: /),
      });
    }
    expect(await call(actions, { path: "/v1/file_uploads", method: "POST" })).toMatchObject({
      status: "error",
      error: expect.stringContaining("not allowed"),
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("says how to connect Notion when none is connected, and how to fix a broken grant", async () => {
    const none = await call(harness([]).actions, { path: "/anything" });
    expect(none).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^notion_not_connected: /),
    });
    expect(parseConnectionRequired((none as { error?: string }).error)).toEqual({
      kind: "notion",
      service: "Notion",
      state: "not_connected",
      connect: "connect_service",
    });
    const broken = await call(
      harness([{ id: "broken", state: () => "broken", act: null }]).actions,
      { path: "/v1/search", method: "POST" },
    );
    expect(broken).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^notion_connection_broken: /),
    });
    expect(parseConnectionRequired((broken as { error?: string }).error)).toEqual({
      kind: "notion",
      service: "Notion",
      state: "broken",
      connect: "settings",
    });
    const two = [
      { id: "a", state: () => "working", act: { invoke: rs.fn() } },
      { id: "b", state: () => "working", act: { invoke: rs.fn() } },
    ];
    expect(await call(harness(two).actions, { path: "/v1/search", method: "POST" })).toMatchObject({
      status: "error",
      error: expect.not.stringMatching(/^notion_not_connected: /),
    });
  });

  it("names Notion's refusal and a refused token", async () => {
    const { actions, invoke } = harness();
    invoke.mockResolvedValueOnce({
      status: 400,
      data: { object: "error", message: "body.parent should be defined" },
      headers: {},
    });
    expect(await call(actions, { path: "/v1/pages", method: "POST", body: {} })).toEqual({
      status: "error",
      error: "Notion returned HTTP 400: body.parent should be defined",
    });
    invoke.mockRejectedValueOnce(new CredentialRejected({ cause: new Error("401") }));
    expect(await call(actions, { path: "/v1/search", method: "POST" })).toMatchObject({
      status: "error",
      error: expect.stringContaining("renewing"),
    });
  });

  it("requires a fresh approval for every trash or comment and previews the exact change", async () => {
    const { actions, invoke } = harness();
    const write = actions.get(NOTION_WRITE_ACTION)!;
    expect(write.config.requiresApproval).toBe(true);
    expect(await write.preview!(trash)).toMatchObject({
      title: "Move to Notion trash",
      fields: [
        { label: "Title or text", value: "Old plan" },
        { label: "Page or block ID", value: ID },
      ],
    });
    expect(await write.preview!(comment)).toMatchObject({
      title: "Post a Notion comment",
      fields: [
        { label: "Page", value: "Roadmap" },
        { label: "Page ID", value: ID },
        { label: "Comment", value: "Shipped." },
      ],
    });
    expect(await write.execute(trash)).toMatchObject({ status: "error" });
    expect(invoke).not.toHaveBeenCalled();
    expect(await withForwardedApprovalId("approved", () => write.execute(trash))).toMatchObject({
      status: "ok",
      data: { connectionId: "notion-1" },
    });
    expect(invoke).toHaveBeenCalledWith({ operation: "write", input: trash });
  });

  it("refuses a used approval, a stale connection and invalid changes", async () => {
    const used = harness(undefined, async () => false);
    expect(
      await withForwardedApprovalId("approved", () =>
        used.actions.get(NOTION_WRITE_ACTION)!.execute(comment),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringContaining("no unused guardian approval"),
    });
    expect(used.invoke).not.toHaveBeenCalled();

    const { actions, invoke } = harness();
    const write = actions.get(NOTION_WRITE_ACTION)!;
    expect(
      await withForwardedApprovalId("approved", () =>
        write.execute({ ...comment, connectionId: "old-workspace" }),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^notion_connection_changed: /),
    });
    expect(
      await withForwardedApprovalId("approved", () =>
        write.execute({ ...comment, mention: "everyone" }),
      ),
    ).toMatchObject({ status: "error" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("names the approved write for a database change that can lose values", async () => {
    const { actions, invoke } = harness();
    invoke.mockRejectedValueOnce(
      new NotionApprovalNeeded('This change can lose values: it removes the column "Estimate".'),
    );
    expect(
      await call(actions, {
        path: `/v1/databases/${ID}`,
        method: "PATCH",
        body: { properties: { Estimate: null } },
      }),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(
        /^notion_approval_required: .*"Estimate".*Nothing was changed.*change_columns/,
      ),
    });
    expect(
      await actions.get(NOTION_WRITE_ACTION)!.preview!({
        operation: "change_columns",
        connectionId: "notion-1",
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

  it("reports a content mismatch as nothing changed, without retrying", async () => {
    const { actions, invoke } = harness();
    invoke.mockRejectedValueOnce(
      new NotionPrecheckFailed(
        "The approved Notion target's content has changed since the approval.",
      ),
    );
    expect(
      await withForwardedApprovalId("approved", () =>
        actions.get(NOTION_WRITE_ACTION)!.execute(trash),
      ),
    ).toMatchObject({
      status: "error",
      error: expect.stringMatching(/changed since the approval.*Nothing was changed\.$/),
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
