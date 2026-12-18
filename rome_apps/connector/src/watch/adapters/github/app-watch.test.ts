import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";

import { ensureGithubAppWatch, GITHUB_APP_WATCH_ACTION } from "./app-watch.js";

const runAction = rs.fn();
const deps = { appContext: { runAction } } as unknown as AppActionRuntimeDeps;
beforeEach(() => {
  runAction.mockReset();
});

describe("ensureGithubAppWatch", () => {
  it("follows through the GitHub App without supplying a mailbox or secret", async () => {
    runAction.mockResolvedValue({ status: "ok", data: { repo: "acme/widgets" } });
    expect(await ensureGithubAppWatch(deps, "acme/widgets", false)).toEqual({
      ok: true,
      subscription: "created",
    });
    expect(runAction).toHaveBeenCalledWith(GITHUB_APP_WATCH_ACTION, {
      repo: "acme/widgets",
    });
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
});
