import { describe, expect, it } from "@rstest/core";
import {
  MODEL_CATALOG,
  type ModelOptionsResponse,
  readModelSelectionInput,
} from "@rome/api-types/models";
import type { SignedInProviders } from "../../agent/index.js";
import { modelsRoutes } from "./models.js";

async function read(signedIn?: SignedInProviders, autoModel: string | null = null) {
  const app = modelsRoutes({
    ...(signedIn ? { defaultProviders: { ready: async () => {}, signedIn: () => signedIn } } : {}),
    nextModel: { forNewChat: async () => autoModel },
  } as unknown as Parameters<typeof modelsRoutes>[0]);
  const res = await app.request("/models");
  expect(res.status).toBe(200);
  return (await res.json()) as ModelOptionsResponse;
}

const availableProviders = (body: ModelOptionsResponse) => [
  ...new Set(body.models.filter((model) => model.available).map((model) => model.provider)),
];

describe("GET /models", () => {
  it("lists every model a chat can be set to, in the catalog's order", async () => {
    const { models } = await read();
    expect(models.map((model) => model.id)).toEqual(MODEL_CATALOG.map((entry) => entry.id));
    for (const model of models) expect(readModelSelectionInput(model.id)).toBe(model.id);
    expect(models[0]).toEqual({
      id: "anthropic/claude-opus-5-6[1m]",
      name: "Opus 5.6",
      provider: "anthropic",
      common: true,
      available: true,
    });
  });

  it("lists only the exact OpenCode candidates that can run", async () => {
    const app = modelsRoutes({
      nextModel: {
        forNewChat: async () => null,
        forChat: async () => null,
        forChatOnAuto: async () => null,
        canSelectOpenCode: async (model) => model === "google/gemini-3.8-flash",
      },
    });
    const body = (await (await app.request("/models")).json()) as ModelOptionsResponse;
    expect(body.models.filter((row) => row.provider === "opencode")).toEqual([
      {
        id: "opencode/google/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        provider: "opencode",
        common: false,
        available: true,
      },
    ]);
  });

  it("marks the common models", async () => {
    const { models } = await read();
    expect(models.filter((model) => model.common).map((model) => model.name)).toEqual([
      "Opus 5.6",
      "GPT-6.3 Astra",
    ]);
  });

  it("marks a model unavailable when no signed-in provider runs it", async () => {
    const none = { anthropic: false, openai: false, rome_credits: false };
    expect(availableProviders(await read({ ...none, anthropic: true }))).toEqual(["anthropic"]);
    expect(availableProviders(await read({ ...none, openai: true }))).toEqual(["openai"]);
    expect(availableProviders(await read({ ...none, rome_credits: true }))).toEqual(["openai"]);
    expect(availableProviders(await read(none))).toEqual([]);
  });

  it("names the model Auto runs, or null when Rome cannot name it", async () => {
    expect((await read(undefined, "claude-opus-5-6[1m]")).auto).toEqual({
      id: "auto",
      model: "claude-opus-5-6[1m]",
      modelName: "Opus 5.6",
    });
    expect((await read()).auto).toEqual({ id: "auto", model: null, modelName: null });
  });
});
