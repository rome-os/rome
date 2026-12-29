import { describe, expect, it } from "@rstest/core";
import {
  MODEL_CATALOG,
  type ModelOptionsResponse,
  readModelSelectionInput,
} from "@rome/api-types/models";
import type { DefaultProvider, SignedInProviders } from "../../agent/index.js";
import { modelsRoutes } from "./models.js";

async function read(
  signedIn?: SignedInProviders,
  autoModel: string | null = null,
  { current = null, denied }: { current?: DefaultProvider | null; denied?: string[] } = {},
) {
  const app = modelsRoutes({
    ...(signedIn
      ? {
          defaultProviders: {
            ready: async () => {},
            signedIn: () => signedIn,
            current: () => current,
          },
        }
      : {}),
    modelAccounts: {
      read: () => ({
        openai: { state: "available", account: { loggedIn: true, modelsDenied: denied } },
      }),
    },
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

  it("marks a model unavailable when the ChatGPT plan does not serve it", async () => {
    const signedIn = { anthropic: false, openai: true, rome_credits: false };
    const denied = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"];
    const names = (body: ModelOptionsResponse) =>
      body.models.filter((model) => model.available).map((model) => model.name);
    expect(names(await read(signedIn, null, { current: "openai", denied }))).toEqual([
      "GPT-5.6 Terra",
    ]);
    // Rome credits run the gateway's models, whatever the plan serves.
    const credits = { ...signedIn, openai: false, rome_credits: true };
    expect(names(await read(credits, null, { current: "rome_credits", denied }))).toContain(
      "GPT-6.1 Sol",
    );
  });

  it("applies the ChatGPT plan as soon as a login ends Rome credits, before the default moves", async () => {
    const signedIn = { anthropic: false, openai: true, rome_credits: false };
    const body = await read(signedIn, null, {
      current: "rome_credits",
      denied: ["gpt-6.1-sol"],
    });
    expect(body.models.find(({ id }) => id === "openai/gpt-6.1-sol")?.available).toBe(false);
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
