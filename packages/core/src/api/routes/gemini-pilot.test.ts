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
  const pilot = createGeminiPilot(upstream);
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
  const post = (actor: SessionActor, action = "connect", site = "same-origin", preview = true) =>
    runWithSessionActor(actor, () =>
      app.request("/ai-tools/gemini", {
        method: "POST",
        headers: { "content-type": "application/json", "sec-fetch-site": site },
        body: JSON.stringify({ action, preview }),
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
    expect((await post(GUARDIAN, "connect", "same-origin", false)).status).toBe(400);
    expect(pilot.models.size).toBe(0);
    expect((await post(GUARDIAN)).status).toBe(200);
    expect(await read(GUARDIAN)).toMatchObject({
      defaultProvider: {
        provider: "openai",
        autoModel: "gpt-6.2-sol",
        geminiPilot: { preview: true, connected: true },
        newChatModels: ["opencode/google/gemini-3.8-flash"],
      },
    });
    expect(JSON.stringify(await read(member))).not.toContain("gemini");
    expect((await post(member, "disconnect")).status).toBe(404);
    expect((await post(GUARDIAN, "disconnect")).status).toBe(200);
    expect(pilot.models.size).toBe(0);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    pilot.close();
  }
});
