import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Hono } from "hono";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import { APP_PERMISSIONS_SETTING_KEY } from "../../apps/app-permissions.js";
import { createTestDb, type TestDb } from "../../test/helpers.js";
import type { ApiDeps } from "../deps.js";
import {
  admitVisitor,
  visitorChatIdOf,
  visitorChatRoutes,
  type VisitorChatRuntime,
} from "./visitor-chat.js";
import { settings } from "../../db/schema.js";

const ADA: SessionActor = { kind: "visitor", accountId: "acct-ada", email: "ada@example.com" };
const MEMBER: SessionActor = { kind: "visitor", accountId: "acct-mo", email: "mo@example.com" };
const GUARDIAN: SessionActor = { kind: "guardian", userId: "seat", via: "cookie" };

const installed = {
  appId: "notes",
  manifest: { id: "notes" },
  state: "installed",
  enabled: true,
  displayName: "Notes",
};

describe("visitor chat", () => {
  let testDb: TestDb;
  let catalog: Map<string, unknown>;
  let deps: Pick<ApiDeps, "db" | "dashboardAccessState" | "appCatalog">;

  const share = async (value: Record<string, unknown>) => {
    await testDb.db
      .insert(settings)
      .values({ key: APP_PERMISSIONS_SETTING_KEY, value, updatedAt: new Date() })
      .onConflictDoUpdate({ target: settings.key, set: { value } });
  };
  const admit = (actor: SessionActor | undefined, appId = "notes") =>
    actor ? runWithSessionActor(actor, () => admitVisitor(deps, appId)) : admitVisitor(deps, appId);

  beforeEach(async () => {
    testDb = createTestDb();
    catalog = new Map([["notes", installed]]);
    deps = {
      db: testDb.db,
      dashboardAccessState: {
        isCloudEmailAllowed: (email: string) => email === MEMBER.email,
      } as ApiDeps["dashboardAccessState"],
      appCatalog: { get: (id: string) => catalog.get(id) ?? null } as ApiDeps["appCatalog"],
    };
    await share({ allowedApps: [], cloudEmailAccess: { notes: [ADA.email] }, chatApps: ["notes"] });
  });

  afterEach(() => testDb.close());

  it("derives one chat per visitor and app", () => {
    const id = visitorChatIdOf("visitor:acct-ada", "notes");
    expect(id).toMatch(/^app-visitor-[0-9a-f]{24}$/);
    expect(visitorChatIdOf("visitor:acct-ada", "notes")).toBe(id);
    expect(visitorChatIdOf("visitor:acct-bo", "notes")).not.toBe(id);
    expect(visitorChatIdOf("visitor:acct-ada", "todo")).not.toBe(id);
  });

  it("admits a signed-in visitor of a shared app whose chat is on, to their own chat", async () => {
    expect(await admit(ADA)).toEqual({
      ok: true,
      owner: "visitor:acct-ada",
      chatId: visitorChatIdOf("visitor:acct-ada", "notes"),
      appId: "notes",
      appName: "Notes",
    });
  });

  it("refuses someone not signed in, the guardian and a member", async () => {
    expect(await admit(undefined)).toMatchObject({ ok: false, status: 401 });
    expect(await admit({ kind: "anonymous" })).toMatchObject({ ok: false, status: 401 });
    expect(await admit(GUARDIAN)).toMatchObject({ ok: false, status: 403 });
    expect(await admit(MEMBER)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a visitor the app is not shared with", async () => {
    const bo: SessionActor = { kind: "visitor", accountId: "acct-bo", email: "bo@example.com" };
    expect(await admit(bo)).toMatchObject({ ok: false, status: 403 });
    // Anyone with the link may chat once they sign in.
    await share({ allowedApps: ["notes"], cloudEmailAccess: {}, chatApps: ["notes"] });
    expect(await admit(bo)).toMatchObject({ ok: true });
  });

  it("refuses at the next request once the chat is off, the share ends or the app is gone", async () => {
    await share({ allowedApps: [], cloudEmailAccess: { notes: [ADA.email] }, chatApps: [] });
    expect(await admit(ADA)).toMatchObject({ ok: false, status: 403 });

    await share({ allowedApps: [], cloudEmailAccess: {}, chatApps: ["notes"] });
    expect(await admit(ADA)).toMatchObject({ ok: false, status: 403 });

    await share({ allowedApps: [], cloudEmailAccess: { notes: [ADA.email] }, chatApps: ["notes"] });
    catalog.delete("notes");
    expect(await admit(ADA)).toMatchObject({ ok: false, status: 404 });
    catalog.set("notes", { ...installed, enabled: false });
    expect(await admit(ADA)).toMatchObject({ ok: false, status: 404 });
  });

  describe("routes", () => {
    const chatId = () => visitorChatIdOf("visitor:acct-ada", "notes");
    let runtime: VisitorChatRuntime;
    let app: Hono;

    beforeEach(() => {
      runtime = {
        ensureChat: rs.fn(async () => {}),
        messages: rs.fn(async () => []),
        turns: rs.fn(() => []),
        events: rs.fn((c) => c.json({ events: true })),
        send: rs.fn(async () => ({ status: 200 as const, body: { turnId: "t1" } })),
        turnIn: rs.fn(async (chat: string, turnId: string) => chat === chatId() && turnId === "t1"),
        stream: rs.fn((c) => c.json({ streaming: true })),
        stop: rs.fn(async () => ({ status: 200 as const, body: { stopped: true } })),
      };
      app = new Hono().route("/", visitorChatRoutes(deps, runtime));
    });

    const request = (actor: SessionActor, path: string, init?: RequestInit) =>
      runWithSessionActor(actor, () => app.request(`/visitor-chat/notes${path}`, init));

    it("opens the visitor's own chat", async () => {
      const res = await request(ADA, "/open", { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ chatId: chatId(), appId: "notes", name: "Notes" });
      expect(runtime.ensureChat).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: chatId() }),
      );
    });

    it("sends text alone into the visitor's own chat", async () => {
      const res = await request(ADA, "/turns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "hi",
          inputId: "00000000-0000-4000-8000-000000000000",
          skillName: "notes:wipe",
          largeModelSelection: "claude-opus",
          files: [{ name: "x" }],
        }),
      });
      expect(res.status).toBe(200);
      expect(runtime.send).toHaveBeenCalledWith(chatId(), {
        text: "hi",
        inputId: "00000000-0000-4000-8000-000000000000",
      });
      const empty = await request(ADA, "/turns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: " " }),
      });
      expect(empty.status).toBe(400);
    });

    it("sends the visitor's answer to a card, and nothing else with it", async () => {
      const answer = {
        type: "interaction_result",
        toolUseId: "q1",
        messageId: "m1",
        output: { answers: [] },
      };
      const res = await request(ADA, "/turns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parts: [answer], inputId: "00000000-0000-4000-8000-000000000001" }),
      });
      expect(res.status).toBe(200);
      expect(runtime.send).toHaveBeenCalledWith(chatId(), {
        parts: [answer],
        inputId: "00000000-0000-4000-8000-000000000001",
      });
      const twoParts = await request(ADA, "/turns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parts: [answer, { type: "text", content: "x" }] }),
      });
      expect(twoParts.status).toBe(400);
    });

    it("follows the visitor's own chat's live events", async () => {
      expect((await request(ADA, "/events")).status).toBe(200);
      expect(runtime.events).toHaveBeenCalledWith(expect.anything(), chatId());
    });

    it("follows and stops only a turn of the visitor's own chat", async () => {
      expect((await request(ADA, "/turns/t1/stream")).status).toBe(200);
      expect((await request(ADA, "/turns/t2/stream")).status).toBe(404);
      expect((await request(ADA, "/turns/t2/interrupt", { method: "POST" })).status).toBe(404);
      expect(runtime.stop).not.toHaveBeenCalled();
      expect((await request(ADA, "/turns/t1/interrupt", { method: "POST" })).status).toBe(200);
    });

    it("refuses an app id no app can have as an app not shared, after the sign-in", async () => {
      const bad = (actor?: SessionActor) =>
        actor
          ? runWithSessionActor(actor, () =>
              app.request("/visitor-chat/%2F%2F/open", { method: "POST" }),
            )
          : app.request("/visitor-chat/%2F%2F/open", { method: "POST" });
      expect((await bad()).status).toBe(401);
      expect((await bad(ADA)).status).toBe(403);
    });

    it("refuses a member before any route runs", async () => {
      const res = await request(MEMBER, "/open", { method: "POST" });
      expect(res.status).toBe(403);
      expect(runtime.ensureChat).not.toHaveBeenCalled();
    });
  });
});
