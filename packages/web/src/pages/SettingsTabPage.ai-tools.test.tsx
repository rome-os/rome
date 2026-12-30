// @rstest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import i18n from "@/i18n";
import { AiToolsPanel } from "@/components/ai-tools-panel";
import { useReadAiToolsStatus } from "@/hooks/use-ai-tools-status";

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderView(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: async () => structuredClone(json) } as Response;
}

describe("AI Tools refresh", () => {
  it("puts Gemini beside ChatGPT and Claude and does not contact Google when the form opens", async () => {
    rs.stubGlobal("isSecureContext", true);
    const fetcher = rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/ai-tools/gemini")
        return ok({ url: "https://accounts.google.com/example", attemptId: "test" });
      if (String(input) === "/api/ai-tools/default")
        return ok({
          defaultProvider: {
            provider: null,
            signedIn: { anthropic: false, openai: false, rome_credits: false },
            geminiPilot: { connected: false },
          },
        });
      if (String(input) === "/api/ai-tools/status")
        return ok({ codex: { loggedIn: false }, claude: { loggedIn: false } });
      return ok({});
    });
    const { container } = render(<AiToolsPanel showUsage />);
    await screen.findByText("Gemini");
    const cards = Array.from(container.querySelectorAll("[data-ai-tool-card]"));
    expect(cards.map((c) => c.getAttribute("data-ai-tool-card"))).toEqual([
      "codex",
      "claude",
      "gemini",
    ]);
    expect(cards.every((c) => c.parentElement === cards[0].parentElement)).toBe(true);
    const row = within(cards[2] as HTMLElement);
    expect(row.getByText("Not connected")).toBeTruthy();
    expect(row.queryByRole("button", { name: "API key" })).toBeNull();
    await userEvent.click(row.getByRole("button", { name: "Log in" }));
    const modal = within(await screen.findByRole("dialog", { name: "Log in to Gemini" }));
    expect(
      (await modal.findByRole("link", { name: /Continue with Google/ })).getAttribute("href"),
    ).toBe("https://accounts.google.com/example");
    expect(modal.getByLabelText("Full callback URL").getAttribute("type")).toBe("password");
    await userEvent.click(modal.getByText("Cancel"));
    expect(
      fetcher.mock.calls.some(
        ([url]) => new URL(String(url), window.location.href).origin !== window.location.origin,
      ),
    ).toBe(false);
  });

  it("confirms Gemini logout without logging out another provider", async () => {
    let removed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "/api/ai-tools/default")
        return ok({
          defaultProvider: {
            provider: "openai",
            signedIn: { openai: true },
            geminiPilot: { connected: !removed, revision: "seen" },
          },
        });
      if (String(input) === "/api/ai-tools/gemini") {
        expect(JSON.parse(String(init?.body))).toEqual({ action: "disconnect", revision: "seen" });
        removed = true;
      }
      return ok({});
    });
    render(<AiToolsPanel showUsage />);
    await screen.findByText("Connected");
    await userEvent.click(screen.getByRole("button", { name: "Log out" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Log out of Gemini?" }));
    expect(removed).toBe(false);
    await userEvent.click(dialog.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());
    expect(removed).toBe(true);
  });

  it.each([
    [true, "chatgpt", true],
    [true, "apikey", false],
    [true, undefined, false],
    [false, "chatgpt", false],
  ] as const)("limits ChatGPT credits controls to loggedIn=%s, authMode=%s", async (loggedIn, authMode, visible) => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      if (String(input) === "/api/ai-tools/status")
        return ok({
          codex: {
            loggedIn,
            authMode,
            usage: {
              checkedAt: new Date().toISOString(),
              source: "test",
              fiveHour: { usedPercent: 100 },
            },
          },
        });
      if (String(input) === "/api/settings") return ok({ "aiTools.codex.allowCredits": true });
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel showUsage />);
    await screen.findByRole("button", { name: "Refresh" });
    await screen.findAllByText(loggedIn ? "Connected" : "Not connected");
    if (visible) {
      expect(await screen.findByRole("button", { name: "Settings" })).toBeTruthy();
      expect(await screen.findByRole("group", { name: "ChatGPT credits" })).toBeTruthy();
    } else {
      expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
      expect(screen.queryByRole("group", { name: "ChatGPT credits" })).toBeNull();
    }
  });

  it.each([
    ["chatgpt", true],
    ["apikey", false],
  ] as const)("shows usage of a ChatGPT login with authMode=%s: %s", async (authMode, visible) => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      if (String(input) !== "/api/ai-tools/status") return ok({});
      const usage = {
        checkedAt: new Date().toISOString(),
        source: "test",
        fiveHour: { usedPercent: 37 },
      };
      return ok({ codex: { loggedIn: true, authMode, usage } });
    }) as typeof fetch);
    render(<AiToolsPanel showUsage />);
    await screen.findByText("Connected");
    expect(screen.queryAllByText(/37%/).length > 0).toBe(visible);
    expect(screen.queryAllByText(/^Last checked/).length > 0).toBe(visible);
  });

  it.each([
    [false, { hasCredits: true, unlimited: false, balance: "125.75" }, undefined, null],
    [
      true,
      { hasCredits: true, unlimited: false, balance: "12500.750000" },
      undefined,
      "12,501 credits remaining",
    ],
    [true, { hasCredits: false, unlimited: false, balance: "0" }, undefined, "0 credits remaining"],
    [true, { hasCredits: true, unlimited: true }, undefined, "Unlimited"],
    [true, { hasCredits: false, unlimited: false }, undefined, "No credits available"],
    [true, { hasCredits: true, unlimited: false }, undefined, "Balance unavailable"],
    [true, undefined, undefined, "Balance unavailable"],
    [
      true,
      { hasCredits: true, unlimited: false, balance: "125.75" },
      "Offline",
      "Balance unavailable",
    ],
  ])("shows ChatGPT credit balance only when enabled=%s, credits=%s, error=%s", async (enabled, credits, error, expected) => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({
          codex: {
            loggedIn: true,
            authMode: "chatgpt",
            usage: {
              checkedAt: new Date().toISOString(),
              source: "test",
              fiveHour: { usedPercent: 100 },
              credits,
              error,
            },
          },
        });
      if (url === "/api/settings") return ok({ "aiTools.codex.allowCredits": enabled });
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel showUsage />);
    await screen.findByRole("button", { name: "Settings" });
    if (expected === null) {
      expect(screen.queryByRole("group", { name: "ChatGPT credits" })).toBeNull();
    } else {
      const row = await screen.findByRole("group", { name: "ChatGPT credits" });
      expect(within(row).getByText(expected)).toBeTruthy();
      expect(within(row).queryByRole("progressbar")).toBeNull();
    }
  });

  it("requires confirmation on every enable and keeps failed confirmation open", async () => {
    const stored: Record<string, unknown> = {};
    let fail = false;
    const writes: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({ codex: { loggedIn: true, authMode: "chatgpt" } });
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          writes.push(body);
          if (fail)
            return { ok: false, status: 500, json: async () => ({ error: "Failed" }) } as Response;
          Object.assign(stored, body);
          return ok({ ok: true });
        }
        return ok(stored);
      }
      return ok({});
    }) as typeof fetch);
    const view = render(<AiToolsPanel />);
    const openCredits = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Settings" }));
      const item = await screen.findByRole("menuitemcheckbox", { name: "Allow credit usage" });
      await waitFor(() => expect(item.getAttribute("aria-disabled")).not.toBe("true"));
      await userEvent.click(item);
    };
    await openCredits();
    const dialog = await screen.findByRole("dialog", { name: "Enable credit usage?" });
    expect(within(dialog).getByText(/may spend credits right away/)).toBeTruthy();
    expect(
      within(dialog).getByRole("link", { name: "View ChatGPT usage" }).getAttribute("href"),
    ).toBe("https://chatgpt.com/settings/usage");
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(writes).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toHaveLength(0);
    await openCredits();
    fail = true;
    await userEvent.click(await screen.findByRole("button", { name: "Enable", exact: true }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(stored["aiTools.codex.allowCredits"]).toBeUndefined();
    expect(screen.getByRole("dialog")).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Enable", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored).toEqual({ "aiTools.codex.allowCredits": true });
    view.unmount();
    render(<AiToolsPanel />);
    await openCredits();
    await waitFor(() => expect(stored["aiTools.codex.allowCredits"]).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    const writesBeforeEnable = writes.length;
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Allow credit usage" }));
    expect(await screen.findByRole("dialog", { name: "Enable credit usage?" })).toBeTruthy();
    expect(stored["aiTools.codex.allowCredits"]).toBe(false);
    expect(writes).toHaveLength(writesBeforeEnable);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored["aiTools.codex.allowCredits"]).toBe(false);
    await openCredits();
    await userEvent.click(await screen.findByRole("button", { name: "Enable", exact: true }));
    await waitFor(() => expect(stored["aiTools.codex.allowCredits"]).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps credits in the settings dropdown and preserves the value when saving fails", async () => {
    let enabled = true;
    let fail = true;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({ codex: { loggedIn: true, authMode: "chatgpt" } });
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          if (fail)
            return { ok: false, status: 500, json: async () => ({ error: "Failed" }) } as Response;
          enabled = JSON.parse(String(init.body))["aiTools.codex.allowCredits"];
          return ok({ ok: true });
        }
        return ok({ "aiTools.codex.allowCredits": enabled });
      }
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel />);
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    const settingsButton = await screen.findByRole("button", { name: "Settings" });
    await userEvent.click(settingsButton);
    const toggle = await screen.findByRole("menuitemcheckbox", {
      name: "Allow credit usage",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(toggle.getAttribute("aria-disabled")).not.toBe("true"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitemcheckbox")).toBeNull());
    expect(document.activeElement).toBe(settingsButton);
  });

  it("shows pending state and replaces the displayed provider state", async () => {
    let resolveRefresh!: (response: Response) => void;
    const refreshResponse = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let status: unknown = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok(status);
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/refresh" && init?.method === "POST") {
        return await refreshResponse;
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    await user.click(refresh);

    expect(
      ((await screen.findByRole("button", { name: "Refreshing…" })) as HTMLButtonElement).disabled,
    ).toBe(true);

    status = {
      claude: { loggedIn: false, quotaExhausted: false },
      codex: {
        loggedIn: true,
        quotaExhausted: false,
        solAccess: true,
        lunaAccess: true,
        authMethod: "ChatGPT",
      },
    };
    resolveRefresh(ok(status));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("shows a usage probe failure instead of an old percentage and recovers on refresh", async () => {
    let refreshCount = 0;
    const snapshot = (usedPercent: number) => ({
      checkedAt: "2026-09-28T17:00:00.000Z",
      source: "test",
      sevenDay: { usedPercent },
    });
    const codex = { loggedIn: true, usage: snapshot(29) };
    let status: unknown = { claude: { loggedIn: true, usage: snapshot(100) }, codex };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok(status);
      }
      if (url === "/api/ai-tools/refresh") {
        refreshCount += 1;
        status = {
          claude: {
            loggedIn: true,
            usage:
              refreshCount === 1
                ? { ...snapshot(100), error: "Claude usage request failed with HTTP 429" }
                : snapshot(2),
          },
          codex,
        };
        return ok(status);
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    expect(await screen.findByText("100%")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Usage is unavailable right now.",
    );
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.getByText("29%")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("2%")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps an account logged out when a Refresh from before the logout answers late", async () => {
    const refresh = Promise.withResolvers<Response>();
    const before = { claude: { loggedIn: false }, codex: { loggedIn: true, authMode: "chatgpt" } };
    let status = before;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") return ok(status);
      if (url === "/api/ai-tools/refresh") return refresh.promise;
      if (url === "/api/ai-tools/codex/logout") {
        status = { ...before, codex: { loggedIn: false, authMode: "chatgpt" } };
        return ok({ ok: true });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());

    await act(async () => refresh.resolve(ok(before)));
    await screen.findByRole("button", { name: "Refresh" });
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("keeps an account logged out when the chat card's older read answers late", async () => {
    const probe = Promise.withResolvers<Response>();
    const connected = { claude: { loggedIn: false }, codex: { loggedIn: true } };
    let reads = 0;
    let loggedOut = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/codex/logout") loggedOut = true;
      if (url !== "/api/ai-tools/status") return ok({ defaultProvider: null });
      reads += 1;
      if (reads === 2) return probe.promise;
      return ok(loggedOut ? { ...connected, codex: { loggedIn: false } } : connected);
    });
    function ChatCard() {
      const read = useReadAiToolsStatus();
      return (
        <button type="button" onClick={() => void read().catch(() => {})}>
          Probe
        </button>
      );
    }
    render(
      <>
        <AiToolsPanel />
        <ChatCard />
      </>,
    );
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Probe" }));
    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());
    expect(await screen.findAllByText("Not connected")).toHaveLength(2);

    await act(async () => {
      probe.resolve(ok(connected));
      // The answer passes through several promises before a panel would show it.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("ends Refresh while Rome Cloud still holds the credits read", async () => {
    let refreshed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/refresh") refreshed = true;
      if (url === "/api/ai-tools/rome-credits" && refreshed) return new Promise<Response>(() => {});
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel showRomeCredits />);
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(refreshed).toBe(true));
    expect(await screen.findByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("follows a logout made elsewhere while the tab was hidden", async () => {
    let reads = 0;
    let loggedIn = true;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== "/api/ai-tools/status") return ok({ defaultProvider: null });
      reads += 1;
      return ok({ claude: { loggedIn: false }, codex: { loggedIn } });
    });
    rs.useFakeTimers();
    try {
      render(<AiToolsPanel />);
      await act(() => rs.advanceTimersByTimeAsync(1_000));
      expect(screen.getByText("Connected")).toBeTruthy();
      expect(reads).toBe(1);

      focusManager.setFocused(false);
      loggedIn = false;
      await act(() => rs.advanceTimersByTimeAsync(31 * 60_000));
      expect(reads).toBe(2);
      expect(screen.queryByText("Connected")).toBeNull();
    } finally {
      focusManager.setFocused(undefined);
      rs.useRealTimers();
    }
  });

  it("says so when the status cannot be read after a Refresh", async () => {
    let refreshed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/refresh") refreshed = true;
      if (url === "/api/ai-tools/status" && refreshed) return new Response(null, { status: 503 });
      return ok({ codex: { loggedIn: true } });
    });
    render(<AiToolsPanel />);
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not refresh AI tools.");
  });

  it("keeps the first provider an open key dialog showed when another is saved elsewhere", async () => {
    const list = Promise.withResolvers<Response>();
    const saved: unknown[] = [];
    const deepseek = {
      provider: "deepseek",
      providerName: "DeepSeek",
      hasApiKey: true,
      updatedAt: "2",
    };
    let configured: unknown = null;
    let reads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        reads += 1;
        return ok({
          claude: { loggedIn: false },
          codex: { loggedIn: true },
          anthropicCompatible: configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") return list.promise;
      if (url === "/api/ai-tools/anthropic-compatible-credentials")
        saved.push(JSON.parse(String(init?.body)));
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API key" }));
    const dialog = within(screen.getByRole("dialog"));
    await act(async () =>
      list.resolve(
        ok({
          providers: [
            { id: "minimax", name: "MiniMax", kind: "preset" },
            { id: "deepseek", name: "DeepSeek", kind: "preset" },
          ],
          configured: null,
        }),
      ),
    );
    fireEvent.change(await dialog.findByLabelText("API key"), { target: { value: "typed" } });
    configured = deepseek;
    fireEvent.click(screen.getByRole("button", { name: "Refresh", hidden: true }));
    await waitFor(() => expect(reads).toBe(2));
    await screen.findByRole("button", { name: "Refresh", hidden: true });

    fireEvent.click(dialog.getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(saved).toEqual([{ provider: "minimax", apiKey: "typed" }]));
  });

  it("says when Claude's quota is used up, and when that can't be confirmed", async () => {
    let claude: Record<string, unknown> = {
      loggedIn: true,
      authMethod: "claude.ai",
      quotaExhausted: true,
      quotaExhaustedUntil: "2026-12-09T01:59:00.000Z",
      quotaUnconfirmed: true,
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status" || url === "/api/ai-tools/refresh") {
        return ok({ claude, codex: { loggedIn: false } });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    expect(await screen.findByText("Quota status unknown")).toBeTruthy();
    expect(screen.getByText(/Retry in a chat, or send a message, to check/)).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();

    claude = { ...claude, quotaUnconfirmed: undefined };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Quota used up")).toBeTruthy();
    expect(screen.queryByText(/Retry in a chat/)).toBeNull();
  });

  it("holds the place of an unconfirmed quota's note on the next visit", async () => {
    const claude = {
      loggedIn: true,
      authMethod: "claude.ai",
      quotaExhausted: true,
      quotaUnconfirmed: true,
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      return ok(url === "/api/ai-tools/status" ? { claude, codex: { loggedIn: false } } : {});
    }) as typeof fetch);
    const note = /Retry in a chat, or send a message, to check/;
    render(<AiToolsPanel showUsage={false} />);
    await screen.findByText("Quota status unknown");
    cleanup();

    rs.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
    render(<AiToolsPanel showUsage={false} />);
    expect(screen.getByText(note).getAttribute("data-slot")).toBe("skeleton");
  });

  it("keeps a refresh failure visible", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/refresh" && init?.method === "POST") {
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: "AI tool refresh failed." }),
        } as Response;
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Refresh" }));

    expect((await screen.findByRole("alert")).textContent).toBe("AI tool refresh failed.");
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe("AI Tools destructive actions", () => {
  it("confirms Claude logout and keeps an endpoint failure visible", async () => {
    let logoutCalls = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: true }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/claude/logout" && init?.method === "POST") {
        logoutCalls += 1;
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: "Claude logout was rejected." }),
        } as Response;
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Log out" }));

    expect(logoutCalls).toBe(0);
    const dialog = screen.getByRole("dialog", { name: "Log out of Claude?" });
    expect(within(dialog).getByText("Logs out on this server only.")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(logoutCalls).toBe(1));
    expect(within(dialog).getByText("Claude logout was rejected.")).toBeTruthy();
  });

  it("confirms removing a saved provider key before deleting it", async () => {
    let removed = false;
    let deleteCalls = 0;
    const configured = {
      provider: "minimax",
      providerName: "MiniMax",
      hasApiKey: true,
      updatedAt: "2026-07-12T00:00:00.000Z",
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: removed
            ? { loggedIn: false }
            : { loggedIn: true, authMethod: "stored-compatible", accountType: "MiniMax" },
          codex: { loggedIn: false },
          anthropicCompatible: removed ? null : configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              kind: "preset",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
          ],
          configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "DELETE") {
        deleteCalls += 1;
        removed = true;
        return ok({});
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove" }));

    expect(deleteCalls).toBe(0);
    const dialog = screen.getByRole("dialog", { name: "Remove MiniMax API key?" });
    expect(
      within(dialog).getByText(
        "Claude sessions stop using MiniMax. Restoring it requires a new key.",
      ),
    ).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(deleteCalls).toBe(1));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Remove MiniMax API key?" })).toBeNull(),
    );
  });
});

describe("AI Tools provider presentation", () => {
  it("supports the onboarding visibility and connection-state contract", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: true } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);
    const onConnectedChange = rs.fn();

    render(
      <AiToolsPanel
        hiddenProviders={["gemini"]}
        showHeader={false}
        onConnectedChange={onConnectedChange}
      />,
    );

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.queryByText("Gemini")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    const claudeLogin = screen.getByRole("button", { name: "Log in" });
    const apiKey = screen.getByRole("button", { name: "API key" });
    expect(await screen.findByRole("button", { name: "Log out" })).toBeTruthy();
    expect(screen.getByText("ChatGPT").closest(".bg-surface")).toBeTruthy();
    expect(claudeLogin.parentElement).toBe(apiKey.parentElement);
    expect(claudeLogin.parentElement?.getAttribute("role")).toBe("group");
    expect(
      claudeLogin.compareDocumentPosition(apiKey) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(onConnectedChange).toHaveBeenLastCalledWith(true));
  });

  it("shows ChatGPT before Claude", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    const chatgpt = await screen.findByText("ChatGPT");
    const claude = screen.getByText("Claude");
    expect(screen.getByRole("button", { name: "Browser" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Device code" })).toBeTruthy();
    expect(chatgpt.compareDocumentPosition(claude) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("puts the default first", async () => {
    let state = {
      claude: { loggedIn: true },
      codex: { loggedIn: false },
      provider: "anthropic",
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: state.claude, codex: state.codex });
      }
      if (url === "/api/ai-tools/default") {
        return ok({
          defaultProvider: {
            provider: state.provider,
            signedIn: {
              anthropic: state.claude.loggedIn,
              openai: state.codex.loggedIn,
              rome_credits: false,
            },
            followingChats: 0,
            romeCreditsUsable: false,
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    const { unmount } = render(<AiToolsPanel showUsage />);
    await screen.findByText("Default");
    expect(
      screen.getByText("Claude").compareDocumentPosition(screen.getByText("ChatGPT")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();

    state = { claude: { loggedIn: true }, codex: { loggedIn: true }, provider: "openai" };
    render(<AiToolsPanel showUsage />);
    await screen.findByText("Default");
    await waitFor(() =>
      expect(
        screen.getByText("ChatGPT").compareDocumentPosition(screen.getByText("Claude")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Set as default" })).toBeTruthy();
  });

  it("shows the API provider logo and source instead of Claude login controls", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: {
            loggedIn: true,
            authMethod: "stored-compatible",
            accountType: "MiniMax",
          },
          codex: { loggedIn: true, authMethod: "ChatGPT" },
          anthropicCompatible: {
            provider: "minimax",
            providerName: "MiniMax",
            hasApiKey: true,
            updatedAt: "2026-07-12T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
          ],
          configured: {
            provider: "minimax",
            providerName: "MiniMax",
            hasApiKey: true,
            updatedAt: "2026-07-12T00:00:00.000Z",
          },
        });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    expect(await screen.findByText("API key active")).toBeTruthy();
    expect(screen.getByText("MiniMax")).toBeTruthy();
    expect(screen.queryByText("Logging in via")).toBeNull();
    expect(document.querySelector('img[src="/provider-logos/minimax.svg"]')).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Log out" })).toHaveLength(1);
    const changeProvider = screen.getByRole("button", { name: "Change" });
    const removeProvider = screen.getByRole("button", { name: "Remove" });
    expect(
      changeProvider.compareDocumentPosition(removeProvider) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("Other API providers")).toBeNull();

    const user = userEvent.setup();
    await user.click(changeProvider);
    expect(screen.getByRole("heading", { name: "Other API providers" })).toBeTruthy();

    const providerSelect = screen.getByRole("combobox");
    expect(providerSelect.querySelector('img[src="/provider-logos/minimax.svg"]')).toBeTruthy();

    await user.click(providerSelect);
    expect(
      screen
        .getByRole("option", { name: "MiniMax" })
        .querySelector('img[src="/provider-logos/minimax.svg"]'),
    ).toBeTruthy();
  });

  it("edits one custom environment through JSON and key-value views", async () => {
    let savedBody: Record<string, unknown> | null = null;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              kind: "preset",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
            { id: "custom", name: "Custom", kind: "custom" },
          ],
          configured: null,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "PUT") {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return ok({
          configured: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
              ANTHROPIC_MODEL: "ep-model-updated",
            },
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "API key" }));
    await user.click(screen.getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Custom" }));

    const json = screen.getByRole("textbox", { name: "Custom environment JSON" });
    fireEvent.change(json, {
      target: {
        value: JSON.stringify(
          {
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
              ANTHROPIC_MODEL: "ep-model",
            },
          },
          null,
          2,
        ),
      },
    });

    await user.click(screen.getByRole("radio", { name: "Key / value" }));
    const modelValue = screen.getByRole("textbox", { name: "Environment variable 3 value" });
    expect((modelValue as HTMLInputElement).value).toBe("ep-model");
    await user.clear(modelValue);
    await user.type(modelValue, "ep-model-updated");

    await user.click(screen.getByRole("radio", { name: "Paste JSON" }));
    expect(
      (screen.getByRole("textbox", { name: "Custom environment JSON" }) as HTMLTextAreaElement)
        .value,
    ).toContain('"ANTHROPIC_MODEL": "ep-model-updated"');

    await user.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(savedBody).not.toBeNull());
    expect(savedBody).toEqual({
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
        ANTHROPIC_MODEL: "ep-model-updated",
      },
    });
  });

  it("edits a stored custom API token as a literal value", async () => {
    let savedBody: Record<string, unknown> | null = null;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: { loggedIn: true, authMethod: "stored-compatible", accountType: "Custom" },
          codex: { loggedIn: false },
          anthropicCompatible: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [{ id: "custom", name: "Custom", kind: "custom" }],
          configured: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.example.com/api/plan",
              ANTHROPIC_MODEL: "ep-one",
            },
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "PUT") {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return ok({});
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Change" }));
    const json = screen.getByRole("textbox", { name: "Custom environment JSON" });
    expect((json as HTMLTextAreaElement).value).toContain('"ANTHROPIC_AUTH_TOKEN": "ark-key"');
    fireEvent.change(json, {
      target: { value: (json as HTMLTextAreaElement).value.replace("ep-one", "ep-two") },
    });
    await user.click(screen.getByRole("button", { name: "Save configuration" }));

    await waitFor(() => expect(savedBody).not.toBeNull());
    expect(savedBody).toEqual({
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.example.com/api/plan",
        ANTHROPIC_MODEL: "ep-two",
      },
    });
  });

  it.each([
    "provider list",
    "status",
  ])("edits the environment just saved when the %s cannot be read again", async (failing) => {
    const custom = { provider: "custom", providerName: "Custom", hasApiKey: true };
    let updatedAt = "1";
    let env = { ANTHROPIC_MODEL: "ep-one" };
    let saved = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        if (saved && failing === "status") return new Response(null, { status: 503 });
        return ok({
          claude: { loggedIn: true, authMethod: "stored-compatible" },
          codex: { loggedIn: false },
          anthropicCompatible: { ...custom, updatedAt },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        if (saved && failing === "provider list") return new Response(null, { status: 503 });
        return ok({
          providers: [{ id: "custom", name: "Custom", kind: "custom" }],
          configured: { ...custom, updatedAt, env },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials") {
        saved = true;
        updatedAt = "2";
        env = JSON.parse(String(init?.body)).env;
        return ok({ configured: { ...custom, updatedAt, env } });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    const openEditor = async () => {
      const change = await screen.findByRole("button", { name: "Change" });
      await waitFor(() => expect(change.hasAttribute("disabled")).toBe(false));
      fireEvent.click(change);
      return screen.getByRole("textbox", {
        name: "Custom environment JSON",
      }) as HTMLTextAreaElement;
    };
    const editor = await openEditor();
    fireEvent.change(editor, { target: { value: editor.value.replace("ep-one", "ep-two") } });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect((await openEditor()).value).toContain("ep-two");
  });

  it("fills the editor of a dialog opened before the saved environment is read", async () => {
    const custom = { provider: "custom", providerName: "Custom", hasApiKey: true, updatedAt: "1" };
    const list = Promise.withResolvers<Response>();
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      // With no status, only the provider list names the saved provider.
      if (url === "/api/ai-tools/status") return new Response(null, { status: 503 });
      if (url === "/api/ai-tools/anthropic-compatible-providers") return list.promise;
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "API key" }));
    const save = within(screen.getByRole("dialog")).getByRole("button", { name: /^Save/ });
    expect(save.hasAttribute("disabled")).toBe(true);

    await act(async () =>
      list.resolve(
        ok({
          providers: [{ id: "custom", name: "Custom", kind: "custom" }],
          configured: { ...custom, env: { ANTHROPIC_MODEL: "ep-one" } },
        }),
      ),
    );
    const editor = await screen.findByRole("textbox", { name: "Custom environment JSON" });
    expect((editor as HTMLTextAreaElement).value).toContain("ep-one");
  });

  it("waits for the environment before it offers to change a custom provider", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/anthropic-compatible-providers")
        return new Response(null, { status: 503 });
      return ok({
        claude: { loggedIn: true, authMethod: "stored-compatible" },
        anthropicCompatible: {
          provider: "custom",
          providerName: "Custom",
          hasApiKey: true,
          updatedAt: "1",
        },
      });
    });
    render(<AiToolsPanel />);
    const change = await screen.findByRole("button", { name: "Change" });
    expect(change.hasAttribute("disabled")).toBe(true);
  });

  it.each([
    "saved",
    "removed",
  ])("shows that a key was %s when the status cannot be read again", async (change) => {
    const minimax = {
      provider: "minimax",
      providerName: "MiniMax",
      hasApiKey: true,
      updatedAt: "1",
    };
    const atStart = change === "removed" ? minimax : null;
    let changed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        if (changed) return new Response(null, { status: 503 });
        return ok({
          claude: atStart
            ? { loggedIn: true, authMethod: "stored-compatible" }
            : { loggedIn: false },
          codex: { loggedIn: false },
          anthropicCompatible: atStart,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [{ id: "minimax", name: "MiniMax", kind: "preset" }],
          configured: changed === (change === "saved") ? minimax : null,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials") {
        changed = true;
        return ok(change === "saved" ? { configured: minimax } : {});
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    if (change === "saved") {
      fireEvent.click(await screen.findByRole("button", { name: "API key" }));
      const dialog = within(screen.getByRole("dialog"));
      await dialog.findByText("MiniMax");
      fireEvent.change(dialog.getByLabelText("API key"), { target: { value: "typed" } });
      fireEvent.click(dialog.getByRole("button", { name: /^Save/ }));
      expect(await screen.findByRole("button", { name: "Remove" })).toBeTruthy();
    } else {
      fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Remove" })).toBeNull());
    }
  });

  it("explains that an environment API key must be removed from runtime configuration", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: {
            loggedIn: true,
            authMethod: "environment",
            accountType: "API key",
          },
          codex: { loggedIn: false },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    expect(await screen.findByText("API key active")).toBeTruthy();
    expect(screen.getByText("Environment API key")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByRole("button", { name: "API key" })).toBeTruthy();
  });
});

describe("AI Tools Rome credits", () => {
  function mockPanel(codexLoggedIn: boolean | undefined, credits: unknown, claudeLoggedIn = false) {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: claudeLoggedIn }, codex: { loggedIn: codexLoggedIn } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/rome-credits") return ok({ credits });
      return ok({});
    }) as typeof fetch);
  }

  const credits = {
    grantedMicros: "10000000",
    balanceMicros: "7420000",
    availableMicros: "7420000",
    enabled: true,
  };

  it("shows what is left while credits pay", async () => {
    mockPanel(false, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Rome credits")).toBeTruthy();
    expect(screen.getByText("In use")).toBeTruthy();
    expect(screen.getByText("$7.42")).toBeTruthy();
    expect(screen.getByText("of $10.00")).toBeTruthy();
  });

  it("hides credits while ChatGPT is logged in", async () => {
    mockPanel(true, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides credits while the ChatGPT login is still unknown", async () => {
    mockPanel(undefined, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides credits while Claude is logged in", async () => {
    mockPanel(false, credits, true);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("shows credits the caller already read without reading them again", async () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      return ok({ providers: [], configured: null });
    }) as typeof fetch);
    render(<AiToolsPanel showRomeCredits romeCredits={credits} />);

    expect(await screen.findByText("In use")).toBeTruthy();
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("rome-credits"))).toBe(
      false,
    );
  });

  it("reads an overrun as used up rather than a negative balance", async () => {
    mockPanel(false, { ...credits, balanceMicros: "-12000", availableMicros: "-12000" });
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Used up")).toBeTruthy();
    expect(screen.getByText("$0.00")).toBeTruthy();
  });

  it("marks paused credits", async () => {
    mockPanel(false, { ...credits, enabled: false });
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Paused")).toBeTruthy();
  });

  it("waits for a status read that succeeds before showing the row", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") throw new Error("offline");
      if (url === "/api/ai-tools/rome-credits") return ok({ credits });
      return ok({ providers: [], configured: null });
    }) as typeof fetch);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides the row for an account that was never granted credits", async () => {
    mockPanel(false, null);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Rome credits")).toBeNull());
  });
});
