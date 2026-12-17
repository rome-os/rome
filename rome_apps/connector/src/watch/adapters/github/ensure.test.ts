import { describe, expect, it, rs } from "@rstest/core";
import type { GithubHook, GithubHookClient } from "../../../actions/github-hook-client.js";
import { describeGithubError, ensureGithubEvent, githubTargetFromFilter } from "./ensure.js";

const RELAY_URL = "https://relay.example/h/mbox";
const HOOK_URL = `${RELAY_URL}/apps/connector/github`;

/** A client over GitHub's hooks, which its calls change. */
function makeClient(initial: GithubHook[]) {
  const ops: string[] = [];
  let hooks = [...initial];
  const client: GithubHookClient = {
    listHooks: async () => {
      ops.push("list");
      return [...hooks];
    },
    createHook: async (input) => {
      ops.push(`create:${input.events.join(",")}`);
      const created = { id: 9, events: input.events, config: input.config };
      hooks.push(created);
      return created;
    },
    updateHook: async (hookId, input) => {
      ops.push(`update:${hookId}:${input.events.join(",")}`);
      const updated = { id: hookId, events: input.events, config: input.config };
      hooks = hooks.map((hook) => (hook.id === hookId ? updated : hook));
      return updated;
    },
    deleteHook: async (hookId) => {
      ops.push(`delete:${hookId}`);
      hooks = hooks.filter((hook) => hook.id !== hookId);
    },
  };
  return { client, ops };
}

function ensure(
  hooks: GithubHook[],
  event: string,
  dryRun: boolean,
  names: { asked: string; github: string } = { asked: "acme/widgets", github: "acme/widgets" },
) {
  const { client, ops } = makeClient(hooks);
  const secret = rs.fn(async () => ({ value: "s3cret", minted: false }));
  const run = ensureGithubEvent({
    client,
    targetName: names.asked,
    targetField: "repository.full_name",
    canonicalName: async () => names.github,
    hookUrl: HOOK_URL,
    legacyUrls: [RELAY_URL],
    event,
    dryRun,
    secret,
  });
  return { run, ops, secret };
}

describe("ensureGithubEvent", () => {
  const relayHook = (events: string[], active?: boolean): GithubHook => ({
    id: 1,
    events,
    active,
    config: { url: HOOK_URL },
  });

  it("dry run reports active when Rome's hook already delivers the event", async () => {
    const { run, ops, secret } = ensure(
      [relayHook(["push", "workflow_run"])],
      "workflow_run",
      true,
    );
    expect(await run).toBe("active");
    expect(ops).toEqual(["list"]);
    expect(secret).not.toHaveBeenCalled();
  });

  it("dry run reports inactive and changes nothing when the event is missing", async () => {
    const other: GithubHook = { id: 2, events: ["workflow_run"], config: { url: "https://x" } };
    const { run, ops, secret } = ensure(
      [relayHook(["push"]), relayHook(["*"], false), other],
      "workflow_run",
      true,
    );
    expect(await run).toBe("inactive");
    expect(ops).toEqual(["list"]);
    expect(secret).not.toHaveBeenCalled();
  });

  it("reuses a hook that delivers every event", async () => {
    const { run, ops } = ensure([relayHook(["*"])], "check_suite", false);
    expect(await run).toBe("existing");
    expect(ops).toEqual(["list"]);
  });

  it("merges the event into Rome's existing hook", async () => {
    const { run, ops } = ensure([relayHook(["issues", "pull_request"])], "workflow_run", false);
    expect(await run).toBe("created");
    expect(ops).toEqual(["list", "list", "update:1:issues,pull_request,workflow_run"]);
  });

  it("creates Rome's hook when there is none", async () => {
    const { run, ops, secret } = ensure([], "workflow_run", false);
    expect(await run).toBe("created");
    expect(ops).toEqual(["list", "list", "create:workflow_run"]);
    expect(secret).toHaveBeenCalledTimes(1);
  });
});

describe("ensureGithubEvent with a hook on the mailbox's URL with no name", () => {
  const hook = (id: number, url: string, events: string[]): GithubHook => ({
    id,
    events,
    config: { url },
  });

  it("dry run counts the old hook as Rome's, since it still delivers", async () => {
    const { run, ops } = ensure([hook(3, RELAY_URL, ["push"])], "push", true);
    expect(await run).toBe("active");
    expect(ops).toEqual(["list"]);
  });

  it("moves the old hook to the app's GitHub path when the event is ensured", async () => {
    const { run, ops } = ensure([hook(3, RELAY_URL, ["push"])], "push", false);
    expect(await run).toBe("existing");
    expect(ops).toEqual(["list", "list", "update:3:push"]);
  });

  it("keeps the old hook delivering when GitHub refuses to move it", async () => {
    const { client, ops } = makeClient([hook(3, RELAY_URL, ["push", "issues"])]);
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    client.createHook = async () => {
      ops.push("create");
      throw new Error("create refused");
    };
    const state = await ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    expect(state).toBe("existing");
    expect(ops).toEqual(["list", "list", "update:3", "create", "list"]);
  });

  it("fails when GitHub refuses the move and the secret was just minted", async () => {
    const { client, ops } = makeClient([hook(3, RELAY_URL, ["push", "issues"])]);
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    client.createHook = async () => {
      ops.push("create");
      throw new Error("create refused");
    };
    const run = ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "fresh", minted: true }),
    });
    await expect(run).rejects.toThrow("create refused");
    expect(ops).toEqual(["list", "list", "update:3", "create"]);
  });

  it("fails when GitHub made the replacement but its answer was lost", async () => {
    const legacy = hook(3, RELAY_URL, ["push"]);
    const { client, ops } = makeClient([legacy]);
    let lists = 0;
    client.listHooks = async () => {
      ops.push("list");
      lists += 1;
      return lists <= 2 ? [legacy] : [legacy, hook(9, HOOK_URL, ["push"])];
    };
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    client.createHook = async () => {
      ops.push("create");
      throw new Error("connection reset");
    };
    const run = ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    await expect(run).rejects.toThrow("connection reset");
    expect(ops).toEqual(["list", "list", "update:3", "create", "list"]);
  });

  it("fails when the old hook is gone and the replacement cannot be created", async () => {
    const legacy = hook(3, RELAY_URL, ["push"]);
    const { client, ops } = makeClient([legacy]);
    let lists = 0;
    client.listHooks = async () => {
      ops.push("list");
      lists += 1;
      return lists <= 2 ? [legacy] : [];
    };
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    client.createHook = async () => {
      ops.push("create");
      throw new Error("create refused");
    };
    const run = ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    await expect(run).rejects.toThrow("create refused");
    expect(ops).toEqual(["list", "list", "update:3", "create", "list"]);
  });

  it("fails when the replacement exists but the old hook cannot be deleted", async () => {
    const { client, ops } = makeClient([hook(3, RELAY_URL, ["push"])]);
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    client.deleteHook = async (hookId) => {
      ops.push(`delete:${hookId}`);
      throw new Error("delete refused");
    };
    const run = ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    await expect(run).rejects.toThrow("delete refused");
    expect(ops).toEqual([
      "list",
      "list",
      "update:3",
      "create:push",
      "delete:3",
      "delete:3",
      "list",
    ]);
  });

  it("counts an old hook that is already gone as deleted", async () => {
    const { client, ops } = makeClient([hook(3, RELAY_URL, ["push"])]);
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    client.deleteHook = async (hookId) => {
      ops.push(`delete:${hookId}`);
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    const state = await ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    expect(state).toBe("existing");
    expect(ops).toEqual(["list", "list", "update:3", "create:push", "delete:3"]);
  });

  it("deletes the old hook on a second try after one failure", async () => {
    const { client, ops } = makeClient([hook(3, RELAY_URL, ["push"])]);
    client.updateHook = async () => {
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    let deletes = 0;
    client.deleteHook = async (hookId) => {
      ops.push(`delete:${hookId}`);
      deletes += 1;
      if (deletes === 1) throw new Error("try again");
    };
    const state = await ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    expect(state).toBe("existing");
    expect(ops).toEqual(["list", "list", "create:push", "delete:3", "delete:3"]);
  });

  it("fails when the hook on the new path cannot be updated and the old hook still delivers", async () => {
    const { client, ops } = makeClient([hook(1, HOOK_URL, ["push"]), hook(3, RELAY_URL, ["push"])]);
    client.updateHook = async (hookId) => {
      ops.push(`update:${hookId}`);
      throw Object.assign(new Error("server error"), { status: 502 });
    };
    const run = ensureGithubEvent({
      client,
      targetName: "acme/widgets",
      targetField: "repository.full_name",
      canonicalName: async () => "acme/widgets",
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL],
      event: "push",
      dryRun: false,
      secret: async () => ({ value: "s3cret", minted: false }),
    });
    await expect(run).rejects.toThrow("server error");
    expect(ops).toEqual(["list", "list", "update:1", "list"]);
  });

  it("keeps one hook when both URLs have one, so no event is delivered twice", async () => {
    const { run, ops } = ensure(
      [hook(1, HOOK_URL, ["push"]), hook(3, RELAY_URL, ["issues"])],
      "push",
      false,
    );
    expect(await run).toBe("existing");
    expect(ops).toEqual(["list", "list", "update:1:push,issues", "delete:3"]);
  });
});

describe("ensureGithubEvent with a name in the wrong case", () => {
  it("refuses before touching the webhook and names GitHub's spelling", async () => {
    for (const dryRun of [false, true]) {
      const { run, ops, secret } = ensure([], "workflow_run", dryRun, {
        asked: "Acme/Widgets",
        github: "acme/widgets",
      });
      await expect(run).rejects.toThrow(
        'GitHub spells Acme/Widgets as acme/widgets. Filter repository.full_name on "acme/widgets"',
      );
      expect(ops).toEqual([]);
      expect(secret).not.toHaveBeenCalled();
    }
  });
});

describe("githubTargetFromFilter", () => {
  it("reads the repo, else the org, from the filter", () => {
    expect(
      githubTargetFromFilter([
        { field: "organization.login", equals: "acme" },
        { field: "repository.full_name", equals: "acme/widgets" },
      ]),
    ).toEqual({ repo: "acme/widgets" });
    expect(githubTargetFromFilter([{ field: "organization.login", equals: "acme" }])).toEqual({
      org: "acme",
    });
    expect(githubTargetFromFilter([{ field: "repository.full_name", equals: "widgets" }])).toBe(
      null,
    );
    expect(githubTargetFromFilter([{ field: "action", equals: "completed" }])).toBe(null);
  });
});

describe("describeGithubError", () => {
  it("names the admin requirement when GitHub answers 403 or 404", () => {
    const err = Object.assign(new Error("Not Found"), { status: 404 });
    expect(describeGithubError("acme/widgets", err)).toBe(
      "GitHub refused the webhook on acme/widgets: admin access is required, or it does not exist (HTTP 404)",
    );
  });
});
