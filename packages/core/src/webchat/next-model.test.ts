import { describe, expect, it, rs } from "@rstest/core";
import type { ModelProvider } from "../core/agent-runner.js";
import {
  createModelResolver,
  type AccountedProviderId,
  type AgentDefinition,
  type ModelAccountReports,
} from "../agent/index.js";
import { fakeAccounts, loginsOn, reportOf } from "../test/kit/model-accounts.js";
import { createNextModel, type NextModelChat, type NextModelDeps } from "./next-model.js";

const claude = { id: "anthropic" } as ModelProvider;
const codex = { id: "openai" } as ModelProvider;
const MAIN = { name: "main", tier: "large" } as unknown as AgentDefinition;

/**
 * The next model of a chat on the real resolver, with the default, the
 * session's pin and Rome credits as each case sets them.
 */
function nextModel(
  setup: {
    defaultProvider?: "anthropic" | "openai" | "rome_credits";
    pin?: { providerId: "anthropic" | "openai"; model: string };
    served?: readonly string[];
    held?: AccountedProviderId;
    compatible?: boolean;
  } = {},
  overrides: Partial<NextModelDeps> = {},
) {
  const reports: ModelAccountReports = {
    anthropic: reportOf("available"),
    openai: reportOf("available"),
  };
  const credits = setup.defaultProvider === "rome_credits";
  const resolver = createModelResolver({
    accounts: fakeAccounts(() => reports),
    providers: [claude, codex],
    codexLogins: loginsOn(credits, setup.served ?? null),
    defaults: { ready: async () => {}, current: () => setup.defaultProvider ?? "anthropic" },
  });
  return createNextModel({
    preview: (request) => resolver.preview(request),
    claudeCompatible: async () => setup.compatible === true,
    agent: (name) => (name === "main" ? MAIN : undefined),
    storedModel: (chat) => chat.largeModelSelection ?? null,
    autoSelection: () => null,
    sessionPin: async () => setup.pin,
    onRomeCredits: () => credits,
    heldProvider: () => setup.held,
    ...overrides,
  });
}

/** A chat its owner picked `largeModelSelection` for. */
const picked = (largeModelSelection: string): NextModelChat => ({
  id: "c1",
  largeModelSelection,
  largeModelSelectionBy: "owner",
});

const chat = (largeModelSelection: string | null = null): NextModelChat => ({
  id: "c1",
  largeModelSelection,
  largeModelSelectionBy: largeModelSelection ? "auto" : null,
});

describe("the model a chat's next turn runs", () => {
  it("requires the same upstream model and never offers it on Rome credits", async () => {
    const model = "google/gemini-3.8-flash";
    const preview = rs.fn(async () => ({ providerId: "opencode" as const, model }));
    const options = nextModel({}, { preview });
    expect(await options.canSelectOpenCode?.(model)).toBe(true);
    expect(await options.canSelectOpenCode?.("qwen/qwen3-32b")).toBe(false);
    const credits = nextModel({ defaultProvider: "rome_credits" }, { preview });
    expect(await credits.canSelectOpenCode?.(model)).toBe(false);
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("previews Auto without an OpenCode pin", async () => {
    const options = nextModel(
      {},
      { sessionPin: async () => ({ providerId: "opencode", model: "google/gemini-3.8-flash" }) },
    );
    expect(await options.forChatOnAuto(picked("opencode/google/gemini-3.8-flash"), "main")).toBe(
      "claude-opus-5-6[1m]",
    );
  });

  it("is a new chat's large tier on the default", async () => {
    await expect(nextModel().forNewChat()).resolves.toBe("claude-opus-5-6[1m]");
    await expect(nextModel({ defaultProvider: "openai" }).forNewChat()).resolves.toBe(
      "gpt-6.3-astra",
    );
  });

  it("keeps the session's pin on Auto, as the turn does", async () => {
    // A turn on Sonnet, then Auto: the pick is cleared and the pin holds.
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    await expect(nextModel({ pin }).forChat(chat(), "main")).resolves.toBe("claude-sonnet-5-5");
    // The pin never holds a chat on another provider than the default.
    await expect(
      nextModel({ pin, defaultProvider: "openai" }).forChat(chat(), "main"),
    ).resolves.toBe("gpt-6.3-astra");
  });

  it("runs the stored model ahead of the pin", async () => {
    // Back to default stores Opus and keeps the Sonnet pin: the turn runs Opus.
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    await expect(
      nextModel({ pin }).forChat(chat("anthropic/claude-opus-5-5[1m]"), "main"),
    ).resolves.toBe("claude-opus-5-5[1m]");
  });

  it("names the model Rome credits serve for a stored one they do not", async () => {
    await expect(
      nextModel({ defaultProvider: "rome_credits", served: ["gpt-6.2-sol", "gpt-6-luna"] }).forChat(
        chat("openai/gpt-6.3-astra"),
        "main",
      ),
    ).resolves.toBe("gpt-6.2-sol");
  });

  it("follows what followDefault stores before the turn", async () => {
    const storedModel = rs.fn(() => "openai/gpt-6-luna");
    await expect(
      nextModel({ defaultProvider: "openai" }, { storedModel }).forChat(
        chat("anthropic/claude-sonnet-5-5"),
        "main",
      ),
    ).resolves.toBe("gpt-6-luna");
  });

  it("names none where Rome cannot", async () => {
    // An Anthropic-compatible Claude maps the model to its own.
    await expect(nextModel({ compatible: true }).forChat(chat(), "main")).resolves.toBeNull();
    // An agent Rome does not know, and a stored model it no longer knows.
    await expect(nextModel().forChat(chat(), "ghost")).resolves.toBeNull();
    await expect(nextModel().forChat(chat("anthropic/claude-gone"), "main")).resolves.toBeNull();
  });
});

describe("the model a pinned chat would run on Auto", () => {
  it("is its agent's tier on the default, whatever provider the pick is on", async () => {
    const auto = nextModel({ pin: { providerId: "openai", model: "gpt-6-luna" } });
    await expect(auto.forChatOnAuto(picked("openai/gpt-6-luna"), "main")).resolves.toBe(
      "claude-opus-5-6[1m]",
    );
    await expect(auto.forChat(picked("openai/gpt-6-luna"), "main")).resolves.toBe("gpt-6-luna");
  });

  it("is the model its session last ran on the default provider", async () => {
    // Auto keeps the pin, so after a turn on Sonnet it runs Sonnet, not Opus.
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    await expect(
      nextModel({ pin }).forChatOnAuto(picked("anthropic/claude-sonnet-5-5"), "main"),
    ).resolves.toBe("claude-sonnet-5-5");
  });

  it("is Rome's choice for a chat Rome picks a model for, ahead of the pin", async () => {
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    await expect(
      nextModel({ pin }, { autoSelection: () => "anthropic/claude-opus-5-6[1m]" }).forChatOnAuto(
        picked("anthropic/claude-sonnet-5-5"),
        "main",
      ),
    ).resolves.toBe("claude-opus-5-6[1m]");
  });

  it("leaves the provider the chat is held on, as the pick lets it go", async () => {
    const storedModel = rs.fn(() => null);
    const auto = nextModel({ held: "openai" }, { storedModel });
    await expect(auto.forChatOnAuto(picked("openai/gpt-6-luna"), "main")).resolves.toBe(
      "claude-opus-5-6[1m]",
    );
    expect(storedModel).toHaveBeenLastCalledWith(expect.anything(), null);
    await auto.forChat(chat(), "main");
    expect(storedModel).toHaveBeenLastCalledWith(expect.anything(), "openai");
  });

  it("names none where Rome cannot", async () => {
    await expect(
      nextModel({ compatible: true }).forChatOnAuto(picked("openai/gpt-6-luna"), "main"),
    ).resolves.toBeNull();
  });
});
