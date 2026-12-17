import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";

const ensureGithubWebhookSecret = rs.fn(async () => "s".repeat(64));
rs.mock("../../../actions/connector-github-subscribe/index.js", () => ({
  ensureGithubWebhookSecret,
  MISSING_RELAY_ERROR: "no relay mailbox",
}));

const { ensureGithubAppWatch, GITHUB_APP_WATCH_ACTION } = await import("./app-watch.js");

const MAILBOX = "https://relay.test/h/mailbox.signature";
const runAction = rs.fn();
let relay: { depositUrl?: string } | null = { depositUrl: MAILBOX };
const deps = {
  appContext: {
    db: {},
    runAction,
    repositories: { settings: { get: async () => relay } },
  },
} as unknown as AppActionRuntimeDeps;

beforeEach(() => {
  runAction.mockReset();
  relay = { depositUrl: MAILBOX };
});

describe("ensureGithubAppWatch", () => {
  it("follows through the GitHub App with the app's GitHub path, leaving the key to core", async () => {
    runAction.mockResolvedValue({ status: "ok", data: { repo: "acme/widgets" } });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toEqual({
      ok: true,
      subscription: "created",
    });
    expect(runAction).toHaveBeenCalledWith(GITHUB_APP_WATCH_ACTION, {
      repo: "acme/widgets",
      depositUrl: `${MAILBOX}/apps/connector/github`,
    });
    expect(ensureGithubWebhookSecret).toHaveBeenCalledWith(deps);
  });

  it("only checks on a dry run", async () => {
    runAction.mockResolvedValue({ status: "ok", data: { repo: "acme/widgets" } });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", true)).toEqual({
      ok: true,
      subscription: "inactive",
    });
    expect(runAction).toHaveBeenCalledWith(GITHUB_APP_WATCH_ACTION, {
      repo: "acme/widgets",
      dryRun: true,
    });
  });

  it("leaves the follow to a repository webhook when GitHub is not connected by repository", async () => {
    runAction.mockResolvedValue({
      status: "error",
      error: "github_app_not_connected: GitHub is not connected by repository.",
    });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toBeNull();
    relay = null;
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toBeNull();
  });

  it("passes any other refusal on, such as the app missing from the repository", async () => {
    runAction.mockResolvedValue({
      status: "error",
      error: "github_app_not_installed: Rome's GitHub App is not installed on acme/widgets.",
    });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toEqual({
      ok: false,
      error: "github_app_not_installed: Rome's GitHub App is not installed on acme/widgets.",
    });
  });

  it("refuses a name in a case GitHub's events never carry", async () => {
    runAction.mockResolvedValue({ status: "ok", data: { repo: "Acme/Widgets" } });
    const outcome = await ensureGithubAppWatch(deps, "acme/widgets", true);
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome && !outcome.ok && outcome.error).toContain('"Acme/Widgets"');
  });

  it("refuses another spelling on a real call too, unless the caller has no filter to match", async () => {
    runAction.mockResolvedValue({ status: "ok", data: { repo: "Acme/Widgets" } });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toMatchObject({ ok: false });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false, false)).toEqual({
      ok: true,
      subscription: "created",
    });
  });

  it("says the mailbox is missing when the app path applies but there is none", async () => {
    relay = null;
    runAction.mockResolvedValue({ status: "ok", data: { repo: "acme/widgets" } });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toEqual({
      ok: false,
      error: "no relay mailbox",
    });
  });
});
