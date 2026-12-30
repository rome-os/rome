import { it, expect, rs } from "@rstest/core";
import { createGeminiPilot } from "../../core/gemini-pilot.js";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import { GUARDIAN } from "../../test/signed-in.js";
import { aiToolsRoutes } from "./ai-tools.js";
import { type ApiDeps } from "../deps.js";

it("limits Gemini connection and visibility to the signed-in owner without changing Auto", async () => {
  const upstream = rs.fn(async () => {
    throw new Error("not a model request");
  });
  let connected = false;
  let finish!: (ok: boolean) => void;
  const pilot = createGeminiPilot({
    run: upstream,
    account: async () => (connected ? { id: "test", available: true } : undefined),
    login: async () => ({
      url: "https://accounts.google.com/example",
      exit: new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
      submit: () => {
        finish(true);
        connected = true;
        return true;
      },
    }),
    logout: async () => {
      connected = false;
    },
  });
  const app = aiToolsRoutes({
    geminiPilot: pilot.connection,
    defaultProviders: {
      ready: async () => {},
      current: () => "openai",
      signedIn: () => ({ openai: true }),
      note: () => undefined,
    },
    nextModel: {
      canSelectOpenCode: async (model: string) => pilot.models.has(model),
      forNewChat: async () => "gpt-6.2-sol",
    },
  } as unknown as ApiDeps);
  const read = (actor: SessionActor) =>
    runWithSessionActor(actor, async () => (await app.request("/ai-tools/default")).json());
  const post = (
    actor: SessionActor,
    action = "connect",
    site = "same-origin",
    revision?: string,
    attemptId?: string,
  ) =>
    runWithSessionActor(actor, () =>
      app.request("/ai-tools/gemini", {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": site },
        body: JSON.stringify({ action, revision, attemptId }),
      }),
    );
  const member = {
    kind: "visitor",
    accountId: "visitor",
    email: "member@example.invalid",
  } as const;
  try {
    expect((await post(member)).status).toBe(404);
    expect((await post({ kind: "guardian", userId: "test", via: "loopback" })).status).toBe(404);
    expect((await post(GUARDIAN, "connect", "cross-site")).status).toBe(403);
    expect((await post(GUARDIAN, "invalid")).status).toBe(400);
    expect(pilot.models.size).toBe(0);
    const start = async () =>
      ((await (await post(GUARDIAN, "start")).json()) as { attemptId: string }).attemptId;
    const tabA = await start(),
      tabB = await start();
    expect(tabA).not.toBe(tabB);
    expect((await post(GUARDIAN, "cancel", undefined, undefined, tabA)).status).toBe(409);
    expect((await post(GUARDIAN, "connect", undefined, undefined, tabA)).status).toBe(400);
    expect((await post(GUARDIAN, "connect", undefined, undefined, tabB)).status).toBe(200);
    expect(await read(GUARDIAN)).toMatchObject({
      defaultProvider: {
        provider: "openai",
        autoModel: "gpt-6.2-sol",
        geminiPilot: { connected: true },
        newChatModels: ["opencode/google-ai-plan/gemini-4-neon"],
      },
    });
    expect(JSON.stringify(await read(member))).not.toContain("gemini");
    expect((await post(member, "disconnect")).status).toBe(404);
    expect((await post(GUARDIAN, "disconnect")).status).toBe(409);
    expect((await post(GUARDIAN, "disconnect", undefined, "stale")).status).toBe(409);
    expect(connected).toBe(true);
    expect(
      (await post(GUARDIAN, "disconnect", undefined, pilot.connection.status().revision)).status,
    ).toBe(200);
    expect(pilot.models.size).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    pilot.close();
  }
});
