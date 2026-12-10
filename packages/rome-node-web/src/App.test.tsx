import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "./App";
import { LanguageMenu } from "./components/LanguageMenu";
import type { AuthSession, HostSnapshot } from "./types";

function makeSnapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    phase: "unconfigured",
    since: Date.now() - 5_000,
    configured: false,
    executionEnabled: true,
    autoConnect: true,
    cloudUrl: "https://rome.ai",
    deviceName: "container-node",
    deviceId: null,
    platform: "linux/arm64",
    version: "0.1.0",
    pendingAuth: null,
    lastError: null,
    audit: {
      status: { state: "ok" },
      bytes: 4096,
      requests: 1,
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setupSession(remainingMs: number): AuthSession {
  return {
    authRequired: true,
    authenticated: false,
    passwordSource: "setup",
    canRemovePassword: false,
    setup: { expired: remainingMs === 0, remainingMs, expiresAt: "2000-01-01T00:00:00.000Z" },
  };
}

function submitSetup() {
  for (const label of ["New password", "Confirm password"]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: "docker-pass-1" } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Set password & unlock" }));
}

async function selectLanguage(triggerName: string, optionName: string) {
  const trigger = screen.getByRole("button", { name: triggerName });
  fireEvent.click(trigger);
  const item = await screen.findByRole("menuitemradio", { name: optionName });
  fireEvent.click(item);
}

async function openNodeActions() {
  const trigger = await screen.findByRole("button", { name: "Node actions" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  return screen.findByRole("menu");
}

describe("Rome Node Web UI", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.setItem("rome-node-locale", "en");
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rstest.useRealTimers();
    rstest.restoreAllMocks();
  });

  it("renders password unlock gate when auth is required and unlocks with password", async () => {
    let unlocked = false;
    const onlineSnapshot = makeSnapshot({
      phase: "online",
      configured: true,
      deviceId: "dev_123",
    });

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({
          authRequired: true,
          authenticated: unlocked,
          passwordSource: "file",
        });
      }
      if (url === "/api/auth/login" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { password?: string };
        expect(body.password).toBe("my-secret-pass");
        unlocked = true;
        return jsonResponse({ authRequired: true, authenticated: true, passwordSource: "file" });
      }
      if (url === "/api/status") {
        return jsonResponse(onlineSnapshot);
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    expect(await screen.findByText("Unlock Web UI")).toBeTruthy();
    expect(screen.getByText("Rome")).toBeTruthy();
    expect(screen.getByText("Node")).toBeTruthy();

    await selectLanguage("Switch language", "简体中文");
    expect(screen.getByText("解锁控制面")).toBeTruthy();
    await selectLanguage("切换语言", "English");
    expect(screen.getByText("Unlock Web UI")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "my-secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText("dev_123")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lock UI" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch language" })).toBeTruthy();
    expect(screen.getAllByText("Online")).toHaveLength(1);
    expect(screen.queryByText("Web UI password needed")).toBeNull();
  });

  it("allows setting a custom password from local passwordless mode", async () => {
    const snapshot = makeSnapshot();

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: false, authenticated: true, passwordSource: "none" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/auth/password" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { newPassword?: string };
        expect(body.newPassword).toBe("custom-pass-1");
        return jsonResponse({ authRequired: true, authenticated: true, passwordSource: "file" });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    expect(await screen.findByText("Web UI password needed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Lock UI" })).toBeNull();

    await openNodeActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Set password…" }));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "custom-pass-1" } });
    fireEvent.change(screen.getByLabelText("Confirm password"), {
      target: { value: "custom-pass-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save password" }));

    expect(await screen.findByRole("button", { name: "Lock UI" })).toBeTruthy();
    expect(screen.queryByText("Web UI password needed")).toBeNull();
  });

  it("starts OAuth2 Device Code authorization and shows user code + verification link", async () => {
    let snapshot = makeSnapshot();

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: false, authenticated: true, passwordSource: "none" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/host/authorize" && init?.method === "POST") {
        snapshot = makeSnapshot({
          phase: "authorizing",
          pendingAuth: {
            verificationUri: "https://rome.ai/device",
            verificationUriComplete: "https://rome.ai/device?user_code=ABCD-EFGH",
            userCode: "ABCD-EFGH",
            expiresAt: Date.now() + 600_000,
          },
        });
        return jsonResponse(snapshot);
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    const startBtn = await screen.findByRole("button", { name: "Authorize device" });
    fireEvent.click(startBtn);

    expect(await screen.findByText("ABCD-EFGH")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Open Rome Cloud" });
    expect(link.getAttribute("href")).toBe("https://rome.ai/device?user_code=ABCD-EFGH");
  });

  it("lets a remote session turn execution off and shows how to turn it back on locally", async () => {
    localStorage.setItem("rome-node-locale", "zh-CN");
    let snapshot = makeSnapshot({ configured: true, phase: "online", computerUseEnabled: null });
    const writes: boolean[] = [];
    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/auth/session")
        return jsonResponse({ authenticated: true, authRequired: true, canEnableExecution: false });
      if (String(input) === "/api/host/execution") {
        const { enabled } = JSON.parse(String(init?.body));
        writes.push(enabled);
        snapshot = { ...snapshot, executionEnabled: enabled };
      }
      return jsonResponse(snapshot);
    }) as typeof fetch;
    render(<App />);
    const toggle = await screen.findByRole("switch", { name: "允许远程执行" });
    expect(screen.getAllByRole("switch")).toEqual([toggle]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.hasAttribute("disabled")).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(toggle.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/拒绝远程命令和文件操作/)).toBeTruthy();
    expect(screen.getByText(/rome-node execution on/)).toBeTruthy();
    fireEvent.click(toggle);
    expect(writes).toEqual([false]);
  });

  it("shows separate switches when the host supports Computer Use", async () => {
    let snapshot = makeSnapshot({ configured: true, phase: "online", computerUseEnabled: false });
    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/auth/session") {
        return jsonResponse({ authenticated: true, authRequired: false, canEnableExecution: true });
      }
      if (String(input) === "/api/host/computer-use") {
        snapshot = { ...snapshot, computerUseEnabled: JSON.parse(String(init?.body)).enabled };
      }
      return jsonResponse(snapshot);
    }) as typeof fetch;

    render(<App />);
    const computerUse = await screen.findByRole("switch", { name: "Allow Computer Use" });
    const execution = screen.getByRole("switch", { name: "Allow remote execution" });
    expect(computerUse.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(computerUse);
    await waitFor(() => expect(computerUse.getAttribute("aria-checked")).toBe("true"));
    expect(execution.getAttribute("aria-checked")).toBe("true");
  });

  it("toggles execution and links configured nodes to Rome Cloud for full activity logs", async () => {
    let snapshot = makeSnapshot({
      phase: "online",
      configured: true,
      deviceId: "dev_999",
      executionEnabled: true,
    });

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({
          authRequired: false,
          authenticated: true,
          passwordSource: "none",
          canEnableExecution: true,
        });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/host/execution" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        snapshot = { ...snapshot, executionEnabled: body.enabled };
        return jsonResponse(snapshot);
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    const toggle = await screen.findByRole("switch", { name: "Allow remote execution" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });

    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));

    expect(screen.getByText("Healthy")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View log" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Rome Cloud" })).toBeNull();
    const cloudLink = screen.getByRole("link", { name: "https://rome.ai" });
    expect(cloudLink.getAttribute("href")).toBe("https://rome.ai/dashboard");
  });

  it("disconnects, connects, and asks before clearing credentials from Node actions", async () => {
    let snapshot = makeSnapshot({ configured: true, phase: "online", deviceId: "dev_123" });
    const actions: string[] = [];
    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: true, authenticated: true, passwordSource: "file" });
      }
      if (init?.method === "POST") {
        actions.push(url);
        if (url === "/api/host/disconnect") snapshot = { ...snapshot, phase: "disconnected" };
        if (url === "/api/host/connect") snapshot = { ...snapshot, phase: "online" };
        if (url === "/api/host/credentials/clear") snapshot = makeSnapshot();
      }
      return jsonResponse(snapshot);
    }) as typeof fetch;

    render(<App />);
    expect(await screen.findByText("Online")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset credential…" })).toBeNull();

    await openNodeActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    expect(await screen.findByText("Disconnected")).toBeTruthy();
    await openNodeActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect" }));
    expect(await screen.findByText("Online")).toBeTruthy();

    await openNodeActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Reset credential…" }));
    expect(
      await screen.findByRole("dialog", { name: "Reset local device credential?" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(actions).toEqual(["/api/host/disconnect", "/api/host/connect"]);

    await openNodeActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Reset credential…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reset credential" }));
    expect(await screen.findByRole("button", { name: "Authorize device" })).toBeTruthy();
    expect(actions.at(-1)).toBe("/api/host/credentials/clear");
  });

  it("shows the setup countdown, validates passwords, and unlocks without offering password removal", async () => {
    const snapshot = makeSnapshot();

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse(setupSession(600_000));
      }
      if (url === "/api/auth/setup" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ newPassword: "docker-pass-1" });
        return jsonResponse({
          authRequired: true,
          authenticated: true,
          passwordSource: "file",
          canRemovePassword: false,
        });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    expect(await screen.findByText("Set up Web UI password")).toBeTruthy();
    expect(screen.getByRole("timer").textContent).toBe("Time left to set a password: 10:00");
    expect(document.activeElement).toBe(screen.getByLabelText("New password"));
    fireEvent.click(screen.getByRole("button", { name: "Set password & unlock" }));
    expect(screen.getByRole("alert").textContent).toBe("Password must be at least 6 characters.");
    submitSetup();

    await openNodeActions();
    expect(screen.getByRole("menuitem", { name: "Change password…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Remove password…" })).toBeNull();
  });

  it("shows the locked state on arrival and reopens setup when the server reports a new window", async () => {
    let finishRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const fetchSession = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(0)))
      .mockReturnValueOnce(refresh);
    globalThis.fetch = fetchSession;

    render(<App />);
    expect(await screen.findByText("First-run setup locked")).toBeTruthy();
    expect(screen.getByText(/Restart the container.*ROME_NODE_UI_PASSWORD/)).toBeTruthy();
    expect(screen.queryByLabelText("New password")).toBeNull();
    const button = screen.getByRole<HTMLButtonElement>("button", { name: "Check status again" });
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(fetchSession).toHaveBeenCalledTimes(2);

    finishRefresh(jsonResponse(setupSession(600_000)));
    expect(await screen.findByLabelText("New password")).toBeTruthy();
    expect(screen.getByRole("timer").textContent).toContain("10:00");
  });

  it("ticks down and locks setup at the deadline even when the server clock differs", async () => {
    rstest.useFakeTimers();
    globalThis.fetch = rstest.fn(async () => jsonResponse(setupSession(2500)));

    await act(async () => {
      render(<App />);
    });
    expect(screen.getByRole("timer").textContent).toContain("0:03");
    fireEvent.click(screen.getByRole("button", { name: "Set password & unlock" }));
    expect(screen.getByRole("alert").textContent).toBe("Password must be at least 6 characters.");
    await act(async () => {
      await rstest.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByRole("timer").textContent).toContain("0:02");
    await act(async () => {
      await rstest.advanceTimersByTimeAsync(1499);
    });
    expect(screen.getByRole("timer").textContent).toContain("0:01");
    await act(async () => {
      await rstest.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText("First-run setup locked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set password & unlock" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("checks the server immediately when a tab becomes visible past the deadline", async () => {
    rstest.useFakeTimers();
    const fetchSession = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(2500)))
      .mockResolvedValueOnce(jsonResponse(setupSession(0)));
    globalThis.fetch = fetchSession;

    await act(async () => {
      render(<App />);
    });
    expect(screen.getByRole("timer").textContent).toContain("0:03");
    rstest.setSystemTime(Date.now() + 2500);
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(screen.getByText("First-run setup locked")).toBeTruthy();
    expect(fetchSession).toHaveBeenCalledTimes(2);
  });

  it("keeps the app unlocked when a session refresh started during setup resolves afterward", async () => {
    rstest.useFakeTimers();
    let finishSetup!: (response: Response) => void;
    const setup = new Promise<Response>((resolve) => {
      finishSetup = resolve;
    });
    let finishRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    const fetchMock = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(2500)))
      .mockReturnValueOnce(setup)
      .mockReturnValueOnce(refresh)
      .mockResolvedValueOnce(jsonResponse(makeSnapshot()));
    globalThis.fetch = fetchMock;

    await act(async () => {
      render(<App />);
    });
    submitSetup();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/auth/setup", expect.anything());
    rstest.setSystemTime(Date.now() + 2500);
    fireEvent(document, new Event("visibilitychange"));
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/api/auth/session", expect.anything());

    await act(async () => {
      finishSetup(
        jsonResponse({ authRequired: true, authenticated: true, passwordSource: "file" }),
      );
    });
    expect(screen.getByRole("button", { name: "Lock UI" })).toBeTruthy();

    await act(async () => {
      finishRefresh(jsonResponse(setupSession(0)));
    });
    expect(screen.getByRole("button", { name: "Lock UI" })).toBeTruthy();
    expect(screen.queryByText("First-run setup locked")).toBeNull();
  });

  it.each([410, 400])("locks setup on a setup_expired response with HTTP %d", async (status) => {
    globalThis.fetch = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(600_000)))
      .mockResolvedValueOnce(jsonResponse({ error: "Expired", code: "setup_expired" }, status));

    render(<App />);
    await screen.findByLabelText("New password");
    submitSetup();
    expect(await screen.findByText("First-run setup locked")).toBeTruthy();
    expect(screen.queryByLabelText("New password")).toBeNull();
  });

  it("refreshes the session and switches to login if another browser finished setup", async () => {
    const fetchSession = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(600_000)))
      .mockResolvedValueOnce(jsonResponse({ error: "Conflict", code: "setup_conflict" }, 409))
      .mockResolvedValueOnce(
        jsonResponse({
          authRequired: true,
          authenticated: false,
          passwordSource: "file",
          canRemovePassword: false,
        }),
      );
    globalThis.fetch = fetchSession;

    render(<App />);
    await screen.findByLabelText("New password");
    submitSetup();
    expect(await screen.findByText("Unlock Web UI")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("Password").value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchSession).toHaveBeenNthCalledWith(3, "/api/auth/session", expect.anything());
  });

  it("clears a transient conflict when the refreshed session still allows setup", async () => {
    globalThis.fetch = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(600_000)))
      .mockResolvedValueOnce(jsonResponse({ error: "Conflict", code: "setup_conflict" }, 409))
      .mockResolvedValueOnce(jsonResponse(setupSession(300_000)));

    render(<App />);
    await screen.findByLabelText("New password");
    submitSetup();
    expect(await screen.findByText("Time left to set a password: 5:00")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("New password").value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a session refresh failure after a setup conflict", async () => {
    globalThis.fetch = rstest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(setupSession(600_000)))
      .mockResolvedValueOnce(jsonResponse({ error: "Conflict", code: "setup_conflict" }, 409))
      .mockRejectedValueOnce(new Error("Could not refresh the session"));

    render(<App />);
    await screen.findByLabelText("New password");
    submitSetup();
    expect((await screen.findByRole("alert")).textContent).toBe("Could not refresh the session");
  });

  it("navigates to Computer use log, filters, searches, paginates, inspects content previews, and switches locale", async () => {
    const now = Date.now();
    const bucketStart = Math.floor(now / 600_000) * 600_000;
    const snapshot = makeSnapshot({
      phase: "online",
      configured: true,
      deviceName: "prod-runner",
      deviceId: "dev_log_1",
      audit: { status: { state: "ok" }, bytes: 24_576, requests: 3 },
    });

    const execItem = {
      seq: 30,
      at: now - 60_000,
      kind: "start",
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-git-status",
        from: "caller-cloud-1",
        args: { command: "git", args: ["status", "--short"], cwd: "/workspace/app" },
        envKeys: ["PATH", "HOME"],
      },
      end: {
        seq: 31,
        at: now - 59_750,
        kind: "end",
        action: "exec",
        startSeq: 30,
        outcome: "ok",
        record: {
          durationMs: 250,
          exitCode: 0,
          pid: 4242,
          content: {
            stdout: { size: 12, sha256: "abc123stdout", storedBytes: 12 },
            stderr: { size: 512, sha256: "def456stderr", storedBytes: 512 },
          },
        },
      },
    };

    const failItem = {
      seq: 20,
      at: now - 120_000,
      kind: "start",
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-fail-test",
        from: "caller-cloud-2",
        args: { command: "npm", args: ["test"], cwd: "/workspace/app" },
      },
      end: {
        seq: 21,
        at: now - 118_000,
        kind: "end",
        action: "exec",
        startSeq: 20,
        outcome: "exit_nonzero",
        record: {
          durationMs: 2000,
          exitCode: 1,
          content: {
            stderr: { size: 300_000, sha256: "fail789", storedBytes: 300_000 },
          },
        },
      },
    };

    const olderTransferItem = {
      seq: 10,
      at: now - 240_000,
      kind: "start",
      action: "transfer.open",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-bin-push",
        from: "caller-cloud-3",
        args: { direction: "push", path: "/tmp/blob.bin" },
      },
      end: {
        seq: 11,
        at: now - 239_900,
        kind: "end",
        action: "transfer.open",
        startSeq: 10,
        outcome: "ok",
        record: {
          durationMs: 100,
          bytes: 2048,
          sha256: "binsha256",
          content: {
            file: { size: 2048, sha256: "binsha256", storedBytes: 2048 },
          },
        },
      },
    };

    const requestedUrls: string[] = [];

    rstest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1200,
      width: 1200,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect);

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: false, authenticated: true, passwordSource: "none" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/audit/summary") {
        return jsonResponse({
          status: { state: "ok" },
          bytes: 24_576,
          records: 7,
          requests: 3,
          oldestAt: now - 240_000,
          newestAt: now - 59_750,
          retention: { maxAgeDays: 30, maxBytes: 1024 * 1024 * 1024 },
          counts: { all: 3, succeeded: 2, failed: 1, no_result: 0 },
        });
      }
      if (url.startsWith("/api/audit/stats")) {
        return jsonResponse({
          since: bucketStart - 24 * 60 * 60 * 1000,
          until: bucketStart + 600_000,
          bucketMs: 600_000,
          groups: [
            { peer: null, bucket: bucketStart, result: "succeeded", count: 2 },
            { peer: null, bucket: bucketStart, result: "failed", count: 1 },
          ],
        });
      }
      if (url === "/api/audit/items" || url.startsWith("/api/audit/items?")) {
        const parsed = new URL(url, "http://localhost");
        const resultFilter = parsed.searchParams.get("result");
        const textFilter = parsed.searchParams.get("text");
        const beforeSeq = parsed.searchParams.get("beforeSeq");
        if (beforeSeq === "20") {
          return jsonResponse({ items: [olderTransferItem], hasMore: false });
        }
        if (resultFilter === "failed") {
          return jsonResponse({ items: [failItem], hasMore: false });
        }
        if (textFilter === "git") {
          return jsonResponse({ items: [execItem], hasMore: false });
        }
        return jsonResponse({ items: [execItem, failItem], hasMore: true });
      }
      if (url === "/api/audit/items/30/content/stdout") {
        return jsonResponse({
          seq: 30,
          name: "stdout",
          available: true,
          size: 12,
          storedBytes: 12,
          sha256: "abc123stdout",
          previewBytes: 12,
          truncated: false,
          isBinary: false,
          text: "M README.md\n",
        });
      }
      if (url === "/api/audit/items/30/content/stderr") {
        return jsonResponse({
          seq: 30,
          name: "stderr",
          available: false,
          size: 512,
          storedBytes: 512,
          sha256: "def456stderr",
          previewBytes: 0,
          truncated: false,
          isBinary: false,
          text: null,
        });
      }
      if (url === "/api/audit/items/10/content/file") {
        return jsonResponse({
          seq: 10,
          name: "file",
          available: true,
          size: 2048,
          storedBytes: 2048,
          sha256: "binsha256",
          previewBytes: 2048,
          truncated: false,
          isBinary: true,
          text: null,
        });
      }
      if (url === "/api/audit/items/20/content/stderr") {
        return jsonResponse({
          seq: 20,
          name: "stderr",
          available: true,
          size: 300_000,
          storedBytes: 300_000,
          sha256: "fail789",
          previewBytes: 262_144,
          truncated: true,
          isBinary: false,
          text: "ERR_TEST_FAILED",
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    // Open Computer use log via the Log tab.
    const logTab = await screen.findByRole("tab", { name: "Log" });
    fireEvent.click(logTab);
    expect(window.location.pathname).toBe("/log");

    // Activity summary, storage meta, and initial rows render.
    expect(await screen.findByText(/git status --short/)).toBeTruthy();
    expect(screen.getByText(/npm test/)).toBeTruthy();
    expect(screen.getByText(/3 requests · 30d retention/)).toBeTruthy();

    // Load older page appends the binary transfer row.
    fireEvent.click(screen.getByRole("button", { name: "Load older" }));
    expect(await screen.findByText(/\/tmp\/blob\.bin/)).toBeTruthy();

    // Select the exec row and verify detail facts + stdout text + pruned stderr.
    fireEvent.click(screen.getByRole("button", { name: /git status --short/ }));
    expect(await screen.findByText("req-git-status")).toBeTruthy();
    expect(screen.getByText("caller-cloud-1")).toBeTruthy();
    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.getByText("2 names, no values")).toBeTruthy();
    expect(await screen.findByText(/M README\.md/)).toBeTruthy();
    expect(await screen.findByText("Removed by the retention rule.")).toBeTruthy();

    // Switch language to Simplified Chinese and verify Log UI + detail labels translate.
    await selectLanguage("Switch language", "简体中文");
    expect(screen.getByRole("tab", { name: "日志" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "审计日志" })).toBeTruthy();
    expect(screen.getByText("未验证")).toBeTruthy();
    expect(screen.getByText("该内容已按保留策略清理。")).toBeTruthy();

    // Switch back to English for remaining assertions.
    await selectLanguage("切换语言", "English");
    expect(screen.getByRole("tab", { name: "Log" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Audit log" })).toBeTruthy();

    // Select the binary transfer row and verify binary notice.
    fireEvent.click(screen.getByRole("button", { name: /\/tmp\/blob\.bin/ }));
    expect(await screen.findByText(/Binary payload.*preview omitted/)).toBeTruthy();

    // Filter by Failed -> queries /api/audit/items?limit=200&result=failed and shows truncated stderr.
    fireEvent.click(screen.getByRole("radio", { name: /Failed/ }));
    await waitFor(() => {
      expect(
        requestedUrls.some((u) => u.includes("/api/audit/items") && u.includes("result=failed")),
      ).toBe(true);
    });
    fireEvent.click(await screen.findByRole("button", { name: /npm test/ }));
    expect(await screen.findByText(/ERR_TEST_FAILED/)).toBeTruthy();
    expect(screen.getByText(/first 256 kB shown/i)).toBeTruthy();

    // Search input debounces and queries with text=git.
    fireEvent.click(screen.getByRole("radio", { name: /All/ }));
    const searchInput = screen.getByRole("searchbox", { name: "Search commands" });
    fireEvent.change(searchInput, { target: { value: "git" } });
    await waitFor(
      () => {
        expect(
          requestedUrls.some((u) => u.includes("/api/audit/items") && u.includes("text=git")),
        ).toBe(true);
      },
      { timeout: 1500 },
    );
  });

  it("shows unavailable alert on /log when audit DB cannot be read and handles 401 session expiry", async () => {
    window.history.replaceState(null, "", "/log");
    const snapshot = makeSnapshot({
      phase: "online",
      configured: true,
      audit: {
        status: { state: "unavailable", code: "unreadable", message: "SQLITE_NOTADB" },
        bytes: 0,
        requests: 0,
      },
    });
    let expireSession = false;

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: true, authenticated: true, passwordSource: "file" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/audit/summary") {
        if (expireSession) return jsonResponse({ error: "Authentication required." }, 401);
        return jsonResponse({
          status: { state: "unavailable", code: "unreadable", message: "SQLITE_NOTADB" },
          bytes: 0,
          records: 0,
          requests: 0,
          oldestAt: null,
          newestAt: null,
          retention: { maxAgeDays: 30, maxBytes: 1024 * 1024 * 1024 },
          counts: null,
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    expect(await screen.findByText(/The audit log file cannot be read\./)).toBeTruthy();
    expect(screen.getByText("SQLITE_NOTADB")).toBeTruthy();
    expect(screen.queryByRole("searchbox", { name: "Search commands" })).toBeNull();

    // Clicking Refresh after session expires transitions back to Unlock Web UI.
    expireSession = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Unlock Web UI")).toBeTruthy();
  });

  it("discards stale pagination on filter change, preserves older pages on focus refresh, refreshes completed truncated detail, and clamps long searches", async () => {
    window.history.replaceState(null, "", "/log");
    const now = Date.now();
    const snapshot = makeSnapshot({
      phase: "online",
      configured: true,
      audit: { status: { state: "ok" }, bytes: 2048, requests: 3 },
    });

    const runningItem = {
      seq: 30,
      at: now - 10_000,
      kind: "start" as const,
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-long-running",
        from: "caller-1",
        args: { command: "python3", args: ["run_long_task.py"], cwd: "/workspace" },
        recordTruncated: true,
      },
      end: null,
    };

    const completedItem = {
      ...runningItem,
      end: {
        seq: 31,
        at: now - 5_000,
        kind: "end" as const,
        action: "exec",
        startSeq: 30,
        outcome: "ok" as const,
        record: {
          durationMs: 5000,
          exitCode: 0,
          content: { stdout: { size: 12, sha256: "abc123", storedBytes: 12 } },
        },
      },
    };

    const olderSucceededItem = {
      seq: 10,
      at: now - 120_000,
      kind: "start" as const,
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-older-page",
        from: "caller-1",
        args: { command: "echo", args: ["older-page-row"], cwd: "/tmp" },
      },
      end: {
        seq: 11,
        at: now - 119_000,
        kind: "end" as const,
        action: "exec",
        startSeq: 10,
        outcome: "ok" as const,
        record: { durationMs: 12, exitCode: 0 },
      },
    };

    const failedItem = {
      seq: 20,
      at: now - 60_000,
      kind: "start" as const,
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: "req-failed-only",
        from: "caller-1",
        args: { command: "false", args: ["failed-only-row"], cwd: "/tmp" },
      },
      end: {
        seq: 21,
        at: now - 59_000,
        kind: "end" as const,
        action: "exec",
        startSeq: 20,
        outcome: "exit_nonzero" as const,
        record: { durationMs: 9, exitCode: 1 },
      },
    };

    let requestFinished = false;
    let detailFetchCount = 0;
    let resolveDelayedLoadMore: ((res: Response) => void) | null = null;
    const seenTextParams: string[] = [];

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: false, authenticated: true, passwordSource: "none" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/audit/summary") {
        return jsonResponse({
          status: { state: "ok" },
          bytes: 2048,
          records: 6,
          requests: 3,
          oldestAt: now - 120_000,
          newestAt: now - 5_000,
          retention: { maxAgeDays: 30, maxBytes: 1024 * 1024 * 1024 },
          counts: { all: 3, succeeded: 2, failed: 1, no_result: 0 },
        });
      }
      if (url.startsWith("/api/audit/stats")) {
        return jsonResponse({ since: now - 86_400_000, until: now, bucketMs: 600_000, groups: [] });
      }
      if (url.startsWith("/api/audit/items?")) {
        const parsed = new URL(url, "http://localhost");
        const resultFilter = parsed.searchParams.get("result");
        const beforeSeq = parsed.searchParams.get("beforeSeq");
        const textParam = parsed.searchParams.get("text");
        if (textParam !== null) seenTextParams.push(textParam);

        if (beforeSeq && resultFilter === null) {
          if (resolveDelayedLoadMore === null) {
            return new Promise<Response>((resolve) => {
              resolveDelayedLoadMore = resolve;
            });
          }
          return jsonResponse({ items: [olderSucceededItem], hasMore: false });
        }
        if (resultFilter === "failed") {
          return jsonResponse({ items: [failedItem], hasMore: false });
        }
        return jsonResponse({
          items: [requestFinished ? completedItem : runningItem],
          hasMore: true,
        });
      }
      if (url === "/api/audit/items/30") {
        detailFetchCount += 1;
        return jsonResponse({ item: requestFinished ? completedItem : runningItem });
      }
      if (url === "/api/audit/items/30/content/stdout") {
        return jsonResponse({
          seq: 30,
          name: "stdout",
          available: true,
          size: 12,
          storedBytes: 12,
          sha256: "abc123",
          previewBytes: 12,
          truncated: false,
          isBinary: false,
          text: "task done!\n",
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);

    // 1. Select truncated running item -> initial expanded detail has end: null (No result).
    fireEvent.click(await screen.findByRole("button", { name: /run_long_task\.py/ }));
    expect(await screen.findByText("req-long-running")).toBeTruthy();
    expect(detailFetchCount).toBe(1);

    // 2. While the detail sheet stays open, the command finishes and a focus refresh arrives ->
    // expandedDetail must refetch for the new end seq and display stdout.
    requestFinished = true;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(detailFetchCount).toBeGreaterThanOrEqual(2);
    });
    expect(await screen.findByText(/task done!/)).toBeTruthy();

    // Close the detail sheet so the underlying list controls are interactive.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("req-long-running")).toBeNull();
    });

    // 3. Trigger Load older (stays in-flight), then switch to Failed before it resolves.
    fireEvent.click(screen.getByRole("button", { name: /Load older/i }));
    await waitFor(() => {
      expect(resolveDelayedLoadMore).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("radio", { name: /Failed/ }));
    expect(await screen.findByRole("button", { name: /failed-only-row/ })).toBeTruthy();

    // Resolve the delayed All-query Load older response; it must be discarded.
    const resolveStale = resolveDelayedLoadMore as unknown as (res: Response) => void;
    resolveStale(jsonResponse({ items: [olderSucceededItem], hasMore: false }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /older-page-row/ })).toBeNull();
    });

    // 4. Switch back to All, load older page cleanly, select the older-page row, then fire
    // window focus background refresh; the older row and open sheet must stay intact.
    fireEvent.click(screen.getByRole("radio", { name: /All/ }));
    expect(await screen.findByRole("button", { name: /run_long_task\.py/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Load older/i }));
    const olderRow = await screen.findByRole("button", { name: /older-page-row/ });
    fireEvent.click(olderRow);
    expect(await screen.findByText("req-older-page")).toBeTruthy();

    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(screen.getByText("req-older-page")).toBeTruthy();
    });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("req-older-page")).toBeNull();
    });
    expect(screen.getByRole("button", { name: /older-page-row/ })).toBeTruthy();

    // 5. Pasting a search string > 256 characters clamps to 256 chars instead of sending >256.
    const longQuery = "x".repeat(300);
    const searchInput = screen.getByRole("searchbox", { name: "Search commands" });
    fireEvent.change(searchInput, { target: { value: longQuery } });
    await waitFor(
      () => {
        expect(seenTextParams.some((q) => q.length === 256)).toBe(true);
      },
      { timeout: 1500 },
    );
    expect(seenTextParams.every((q) => q.length <= 256)).toBe(true);
  });

  it("re-fetches loaded pages down to the oldest row without gaps, updates completed older rows, skips list overwrite during Load older, and resets cleanly beyond the page cap", async () => {
    window.history.replaceState(null, "", "/log");
    const now = Date.now();
    const snapshot = makeSnapshot({
      phase: "online",
      configured: true,
      deviceId: "dev-refresh-bridge",
      deviceName: "Bridge Node",
      audit: { status: { state: "ok" }, bytes: 4096, requests: 5 },
    });

    const makeExecItem = (seq: number, label: string, finished = true) => ({
      seq,
      at: now - (5000 - seq) * 1000,
      kind: "start" as const,
      action: "exec",
      startSeq: null,
      outcome: null,
      record: {
        requestId: `req-${label}`,
        from: "caller-1",
        args: { command: "echo", args: [label], cwd: "/tmp" },
      },
      end: finished
        ? {
            seq: seq + 1,
            at: now - (5000 - seq) * 1000 + 200,
            kind: "end" as const,
            action: "exec",
            startSeq: seq,
            outcome: "ok" as const,
            record: {
              durationMs: 200,
              exitCode: 0,
              content: { stdout: { size: 10, sha256: `sha-${seq}`, storedBytes: 10 } },
            },
          }
        : null,
    });

    const row300 = makeExecItem(300, "row-300");
    const row290 = makeExecItem(290, "row-290");
    const row200Unfinished = makeExecItem(200, "row-200-running", false);
    const row200Completed = makeExecItem(200, "row-200-running", true);
    const row500 = makeExecItem(500, "row-500-burst-top");
    const row400 = makeExecItem(400, "row-400-bridge-mid");
    const hugeBurstPages = [
      makeExecItem(2000, "row-2000-huge-top"),
      makeExecItem(1800, "row-1800-huge-p2"),
      makeExecItem(1600, "row-1600-huge-p3"),
      makeExecItem(1400, "row-1400-huge-p4"),
      makeExecItem(1200, "row-1200-huge-p5"),
    ];

    let phase: "initial" | "inflight_load_more" | "bridge_burst" | "huge_burst" = "initial";
    let resolveFirstLoadMore: ((res: Response) => void) | null = null;
    let summaryCalls = 0;

    globalThis.fetch = rstest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/auth/session") {
        return jsonResponse({ authRequired: false, authenticated: true, passwordSource: "none" });
      }
      if (url === "/api/status") {
        return jsonResponse(snapshot);
      }
      if (url === "/api/audit/summary") {
        summaryCalls += 1;
        return jsonResponse({
          status: { state: "ok" },
          bytes: 4096,
          records: 10,
          requests: 5,
          oldestAt: now - 300_000,
          newestAt: now - 1_000,
          retention: { maxAgeDays: 30, maxBytes: 1024 * 1024 * 1024 },
          counts: { all: 5, succeeded: 4, failed: 0, no_result: 1 },
        });
      }
      if (url.startsWith("/api/audit/stats")) {
        return jsonResponse({ since: now - 86_400_000, until: now, bucketMs: 600_000, groups: [] });
      }
      if (url.startsWith("/api/audit/items?")) {
        const parsed = new URL(url, "http://localhost");
        const beforeSeq = parsed.searchParams.get("beforeSeq");

        if (phase === "initial") {
          if (!beforeSeq) {
            return jsonResponse({ items: [row300, row290], hasMore: true });
          }
          return new Promise<Response>((resolve) => {
            resolveFirstLoadMore = resolve;
          });
        }

        if (phase === "inflight_load_more" && !beforeSeq) {
          // Should not overwrite items while Load older is in flight.
          return jsonResponse({ items: [row500], hasMore: true });
        }

        if (phase === "bridge_burst") {
          if (!beforeSeq) {
            return jsonResponse({ items: [row500], hasMore: true });
          }
          if (beforeSeq === "500") {
            return jsonResponse({ items: [row400, row300], hasMore: true });
          }
          if (beforeSeq === "300") {
            return jsonResponse({ items: [row290, row200Completed], hasMore: false });
          }
        }

        if (phase === "huge_burst") {
          if (!beforeSeq) {
            return jsonResponse({ items: [hugeBurstPages[0]], hasMore: true });
          }
          const map: Record<string, (typeof hugeBurstPages)[number]> = {
            "2000": hugeBurstPages[1]!,
            "1800": hugeBurstPages[2]!,
            "1600": hugeBurstPages[3]!,
            "1400": hugeBurstPages[4]!,
          };
          const nextPage = map[beforeSeq];
          if (nextPage) {
            return jsonResponse({ items: [nextPage], hasMore: true });
          }
        }

        return jsonResponse({ items: [], hasMore: false });
      }
      if (url === "/api/audit/items/200/content/stdout") {
        return jsonResponse({
          seq: 200,
          name: "stdout",
          available: true,
          size: 10,
          storedBytes: 10,
          sha256: "sha-200",
          previewBytes: 10,
          truncated: false,
          isBinary: false,
          text: "revalidated\n",
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    render(<App />);
    expect(await screen.findByRole("button", { name: /row-300/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /row-290/ })).toBeTruthy();

    // 1. Start the very first Load older (stays in flight), then fire a background focus refresh.
    // Background refresh updates summary/stats but leaves items intact so no gap forms.
    fireEvent.click(screen.getByRole("button", { name: /Load older/i }));
    await waitFor(() => {
      expect(resolveFirstLoadMore).not.toBeNull();
    });

    const summaryBeforeFocus = summaryCalls;
    phase = "inflight_load_more";
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => {
      expect(summaryCalls).toBeGreaterThan(summaryBeforeFocus);
    });
    expect(screen.getByRole("button", { name: /row-290/ })).toBeTruthy();

    // Finish the first Load older with an unfinished row-200.
    const finishFirstLoadMore = resolveFirstLoadMore as unknown as (res: Response) => void;
    finishFirstLoadMore(jsonResponse({ items: [row200Unfinished], hasMore: false }));
    expect(await screen.findByRole("button", { name: /row-200-running/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /row-290/ })).toBeTruthy();

    // Select unfinished older row-200 so we verify selection retention and completion refresh.
    fireEvent.click(screen.getByRole("button", { name: /row-200-running/ }));
    expect(await screen.findByText("req-row-200-running")).toBeTruthy();

    // 2. A >1-page burst arrives while row-200 finishes. Background refresh re-fetches pages down
    // to seq 200, updating row-200's end record and displaying stdout with no per-row fan-out.
    phase = "bridge_burst";
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByText(/revalidated/)).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText("req-row-200-running")).toBeNull();
    });
    expect(screen.getByRole("button", { name: /row-500-burst-top/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /row-400-bridge-mid/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /row-200-running/ })).toBeTruthy();

    // 3. A burst exceeding the 5-page cap falls back cleanly to page 1 with no silent gap.
    phase = "huge_burst";
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByRole("button", { name: /row-2000-huge-top/ })).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /row-200-running/ })).toBeNull();
    });
  });

  it("supports keyboard focus and navigation in LanguageMenu", () => {
    const onSelectLocale = rstest.fn();
    render(<LanguageMenu locale="en" label="Switch language" onSelectLocale={onSelectLocale} />);

    const trigger = screen.getByRole("button", { name: "Switch language" });
    trigger.focus();

    // Pointer click opens without stealing focus; ArrowDown from the open trigger focuses the first item.
    fireEvent.click(trigger, { detail: 1 });
    const firstItem = screen.getByRole("menuitemradio", { name: "English" });
    const secondItem = screen.getByRole("menuitemradio", { name: "简体中文" });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(document.activeElement).toBe(firstItem);

    const menu = screen.getByRole("menu", { name: "Switch language" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(secondItem);

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(firstItem);

    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(secondItem);

    // Escape closes the menu and restores focus to the trigger.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Pointer click after closing still keeps focus on the trigger (no leaked pending focus).
    fireEvent.click(trigger, { detail: 1 });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();

    // Keyboard-triggered click (Enter/Space, detail === 0) focuses the first menu item immediately.
    fireEvent.click(trigger, { detail: 0 });
    expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "English" }));

    fireEvent.click(screen.getByRole("menuitemradio", { name: "简体中文" }));
    expect(onSelectLocale).toHaveBeenCalledWith("zh-CN");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
