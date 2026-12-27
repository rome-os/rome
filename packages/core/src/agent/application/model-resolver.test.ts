import { describe, expect, it, rs } from "@rstest/core";
import type { ModelProvider, ProviderId } from "../domain/model-port.js";
import { modelResolutionRequest, type ModelResolutionRequest } from "../domain/model-resolution.js";
import { createModelResolver } from "./model-resolver.js";

function provider(id: ProviderId): ModelProvider {
  return {
    id,
    builtinTools: new Set(),
    openSession: async () => {
      throw new Error("Resolution must not open a session");
    },
  };
}

const gemini = { kind: "exact", providerId: "opencode", model: "google/gemini-3.8-flash" } as const;
const openModel = "qwen/qwen3-32b";
function fixture(registered = true) {
  const refresh = rs.fn(async () => true);
  const ready = new Set([gemini.model, openModel]);

  const openCode = provider("opencode");
  const resolver = createModelResolver({
    providers: [provider("openai"), provider("anthropic"), ...(registered ? [openCode] : [])],
    accounts: { read: () => ({}), refresh },
    defaults: { current: () => "openai", ready: async () => {} },
    openCodeModels: ready,
  });
  return { resolver, openCode, ready, refresh };
}

describe("OpenCode model resolution", () => {
  it("rechecks each upstream model at dispatch, even after a successful preview", async () => {
    const { resolver, openCode, ready, refresh } = fixture();
    expect(await resolver.preview(gemini)).toEqual({ providerId: "opencode", model: gemini.model });
    ready.delete(gemini.model);
    await expect(resolver.resolve(gemini)).rejects.toMatchObject({ code: "model_unavailable" });
    expect(await resolver.preview(gemini)).toBeNull();
    expect(await resolver.resolve({ ...gemini, model: openModel })).toEqual({
      modelProvider: openCode,
      model: openModel,
    });
    expect(refresh).not.toHaveBeenCalled();
  });
  it("fails closed when the engine or its availability report is missing", async () => {
    const { resolver, openCode } = fixture(false);
    const noReport = createModelResolver({
      providers: [openCode],
      accounts: { read: () => ({}), refresh: async () => true },
    });
    for (const r of [resolver, noReport]) {
      expect(await r.preview(gemini)).toBeNull();
      await expect(r.resolve(gemini)).rejects.toMatchObject({ code: "model_unavailable" });
    }
  });
  it.each([
    undefined,
    "anthropic",
    "openai",
  ] as const)("never redirects a fork with an OpenCode pin (hold: %s)", async (held) => {
    const { resolver, ready } = fixture();
    const ask = modelResolutionRequest(
      undefined,
      { providerId: "opencode", model: gemini.model },
      { tier: "large" },
      false,
      held,
    );
    expect(await resolver.preview(ask)).toEqual({ providerId: "opencode", model: gemini.model });
    ready.clear();
    await expect(resolver.resolve(ask)).rejects.toMatchObject({ code: "model_unavailable" });
  });
  it("keeps a fork on its exact upstream even for restricted agents", async () => {
    const { resolver, ready } = fixture();
    for (const agent of [
      { providerId: "openai", tier: "small" },
      { providerId: "anthropic", modelId: "claude-sonnet-5-5" },
    ] as const) {
      const ask = modelResolutionRequest(undefined, gemini, agent, false, "anthropic");
      expect(await resolver.preview(ask)).toMatchObject({
        providerId: "opencode",
        model: gemini.model,
      });
      expect(
        await resolver.preview(modelResolutionRequest(undefined, gemini, agent, true)),
      ).toBeNull();
      ready.clear();
      await expect(resolver.resolve(ask)).rejects.toMatchObject({ code: "model_unavailable" });
      ready.add(gemini.model);
    }
  });
  it("never runs an unknown name, a tier or a Rome credits request on OpenCode", async () => {
    const { resolver, ready } = fixture();
    ready.add("unknown");
    const requests: ModelResolutionRequest[] = [
      { ...gemini, model: "unknown" },
      { kind: "tier", tier: "large", providerId: "opencode" },
      { ...gemini, credits: true },
      modelResolutionRequest(
        "opencode/google/gemini-3.8-flash",
        undefined,
        { tier: "large" },
        true,
        "anthropic",
      ),
      modelResolutionRequest(undefined, gemini, { tier: "large" }, true, "anthropic"),
      modelResolutionRequest(
        "opencode/google/gemini-3.8-flash",
        undefined,
        { tier: "large" },
        true,
      ),
    ];
    for (const ask of requests) {
      expect(await resolver.preview(ask)).toBeNull();
      await expect(resolver.resolve(ask)).rejects.toMatchObject({ code: "model_unavailable" });
    }
  });
  it("keeps Auto, Claude and GPT independent of OpenCode", async () => {
    const { resolver, ready } = fixture();
    const has = rs.spyOn(ready, "has");
    const agent = { tier: "large" } as const;
    for (const [id, expected] of [
      [undefined, "openai"],
      ["anthropic/claude-sonnet-5-5", "anthropic"],
      ["openai/gpt-6-luna", "openai"],
    ] as const) {
      const ask = modelResolutionRequest(id, undefined, agent);
      expect((await resolver.resolve(ask)).modelProvider.id).toBe(expected);
    }
    expect(has).not.toHaveBeenCalled();
  });
});
