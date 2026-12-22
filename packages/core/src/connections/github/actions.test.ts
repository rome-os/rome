import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { withoutSecrets } from "../../apps/actions/engine.js";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { parseConnectionRequired } from "../connection-required.js";
import type { ConnectionRegistry } from "../registry.js";
import { registerConnectionTools } from "../tool.js";
import { GITHUB_CALL_ACTION, GITHUB_TOOLS } from "./actions.js";
import { createGithubActor } from "./api.js";
import { acting } from "../test-fixtures.js";

const act = acting(createGithubActor({ material: { accessToken: "gho_x" }, expiresAt: "never" }));
const working = [{ id: "c1", state: () => "working", act }];

function setup(
  answer: () => Promise<Response>,
  entries: Record<string, unknown[]> = { github: working },
) {
  const fetch = rs.fn(async (_url: URL, _init: RequestInit) => answer());
  rs.stubGlobal("fetch", fetch);
  const actions = new ActionRegistryImpl();
  registerConnectionTools(actions, GITHUB_TOOLS, {
    find: (kind: string) => entries[kind] ?? [],
    grantOf: async () => ({ profile: {} }),
  } as unknown as ConnectionRegistry);
  const call = (args: Record<string, unknown>) => actions.get(GITHUB_CALL_ACTION)!.execute(args);
  return { actions, fetch, call };
}

const ok = async () => Response.json({ login: "octocat" });
const user = { path: "/user", method: "GET" };

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("GitHub call", () => {
  it("stays out of what agents are offered, and out of records with its body", () => {
    const { actions } = setup(ok);
    expect(actions.getForAgent(["*"])).toEqual([]);
    const args = { path: "/repos/o/r/hooks", body: { config: { secret: "s3cret" } } };
    expect(withoutSecrets(actions.get(GITHUB_CALL_ACTION)!, args)).toEqual({
      path: "/repos/o/r/hooks",
      body: { secret: true },
    });
  });

  it("calls GitHub as either connection's account", async () => {
    for (const kind of ["github", "github_app"]) {
      const { fetch, call } = setup(ok, { [kind]: working });
      expect(await call({ ...user, query: { page: 2 } })).toMatchObject({
        status: "ok",
        data: { status: 200, data: { login: "octocat" }, connectionId: "c1" },
      });
      const [url, init] = fetch.mock.calls[0];
      expect(String(url)).toBe("https://api.github.com/user?page=2");
      expect((init.headers as Headers).get("Authorization")).toBe("Bearer gho_x");
    }
  });

  it("lets a caller header replace a default spelled in a different case", async () => {
    const { fetch, call } = setup(ok);
    await call({
      ...user,
      headers: { "X-GitHub-API-Version": "2026-03-10", accept: "application/vnd.github.raw" },
    });
    const headers = fetch.mock.calls[0][1].headers as Headers;
    expect(headers.get("x-github-api-version")).toBe("2026-03-10");
    expect(headers.get("accept")).toBe("application/vnd.github.raw");
  });

  it("answers with GitHub's refusal and its status", async () => {
    const { call } = setup(async () =>
      Response.json({ message: "Bad credentials" }, { status: 401 }),
    );
    expect(await call(user)).toMatchObject({
      status: "ok",
      data: { status: 401, data: { message: "Bad credentials" } },
    });
  });

  it("sends the token to GitHub's hosts only", async () => {
    const { fetch, call } = setup(ok);
    expect(await call({ ...user, host: "uploads.github.com" })).toMatchObject({ status: "ok" });
    for (const args of [
      { host: "evil.example.com" },
      { host: "github.com.evil.example" },
      { host: "notgithub.com" },
      { host: "api.github.com@evil.example" },
      { host: "evil.example/api.github.com" },
      { path: "@evil.example/user" },
      { path: ".evil.example/user" },
    ]) {
      expect(await call({ ...user, ...args })).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^Refusing to proxy: /),
      });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("tells a missing connection from a broken one", async () => {
    const required = async (entries: Record<string, unknown[]>) => {
      const result = await setup(ok, entries).call(user);
      return result.status === "error" ? parseConnectionRequired(result.error) : null;
    };
    expect(await required({})).toMatchObject({ kind: "github", state: "not_connected" });
    expect(
      await required({ github_app: [{ id: "c1", state: () => "broken", act: null }] }),
    ).toMatchObject({ state: "broken", connect: "settings" });
  });

  it("says a write's outcome is unknown when GitHub does not answer", async () => {
    const { call } = setup(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await call({ ...user, method: "POST" })).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^GitHub proxy call failed: .*outcome is unknown/),
    });
  });
});
