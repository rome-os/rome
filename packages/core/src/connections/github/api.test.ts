import { Effect } from "effect";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { withoutSecrets } from "../../apps/actions/engine.js";
import { actionResultOf } from "../connectors/connectors.js";
import { createTestDb } from "../../test/db.js";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { acting } from "../test-fixtures.js";

const service = oauthDescriptor("github").service!;
const account = { connectionId: "github-1", profile: { login: "octocat" } };

function setup(answer: () => Promise<Response>) {
  const fetch = rs.fn(async (_url: URL, _init: RequestInit) => answer());
  rs.stubGlobal("fetch", fetch);
  const act = acting(
    service.open(
      account,
      { material: { accessToken: "gho_x" }, expiresAt: "never" },
      { saveProfile: () => {} },
    ),
  );
  const call = async (args: Record<string, unknown>) =>
    actionResultOf(await act.callTool!("call", args));
  return { fetch, call };
}

const ok = async () => Response.json({ login: "octocat" });
const user = { path: "/user", method: "GET" };

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("GitHub call", () => {
  it("answers with GitHub's status, data and headers", async () => {
    const { fetch, call } = setup(ok);
    expect(await call({ ...user, query: { page: 2 } })).toMatchObject({
      status: "ok",
      data: {
        status: 200,
        data: { login: "octocat" },
        headers: { "content-type": "application/json" },
      },
    });
    expect(String(fetch.mock.calls[0][0])).toBe("https://api.github.com/user?page=2");
  });

  it("keeps out of records a webhook's secret in its body and a token in its headers", () => {
    const [{ rome }] = service.tools(account);
    const action = { config: { secretArgs: rome?.secretArgs } } as never;
    const args = {
      path: "/repos/o/r/hooks",
      body: { config: { secret: "s3cret" } },
      headers: { AUTHORIZATION: "Bearer other" },
    };
    expect(withoutSecrets(action, args)).toEqual({
      path: "/repos/o/r/hooks",
      body: { secret: true },
      headers: { secret: true },
    });
  });

  it("lets a caller header replace a default, and refuses one that signs the call", async () => {
    const { fetch, call } = setup(ok);
    await call({
      ...user,
      headers: {
        "X-GitHub-API-Version": "2026-03-10",
        accept: "application/vnd.github.raw",
      },
    });
    const headers = fetch.mock.calls[0][1].headers as Headers;
    expect(headers.get("x-github-api-version")).toBe("2026-03-10");
    expect(headers.get("accept")).toBe("application/vnd.github.raw");
    expect(headers.get("authorization")).toBe("Bearer gho_x");
    expect(await call({ ...user, headers: { authorization: "Bearer other" } })).toMatchObject({
      status: "error",
      error: expect.stringContaining("Authorization header"),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("answers with GitHub's refusal and its status", async () => {
    for (const [status, message] of [
      [404, "Not Found"],
      // An endpoint for GitHub Apps themselves. The connection's token is fine.
      [401, "A JSON web token could not be decoded"],
    ] as const) {
      const { call } = setup(async () => Response.json({ message }, { status }));
      expect(await call(user)).toMatchObject({ status: "ok", data: { status, data: { message } } });
    }
  });

  it("reports a token GitHub refuses", async () => {
    const { call } = setup(async () =>
      Response.json({ message: "Bad credentials" }, { status: 401 }),
    );
    await expect(call(user)).rejects.toBeInstanceOf(CredentialRejected);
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
      { host: "x:y@api.github.com" },
      { host: "api.github.com:22" },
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
});

describe("a refused GitHub token", () => {
  const credential = { material: { accessToken: "gho_x" }, expiresAt: "never" } as const;
  const refused = async () => Response.json({ message: "Bad credentials" }, { status: 401 });
  const renew = (answer: () => Promise<Response>) => {
    const { fetch } = setup(answer);
    return { fetch, renewed: Effect.runPromise(service.renew(credential)) };
  };

  it("stays in use when GitHub takes it on a second look", async () => {
    const { fetch, renewed } = renew(ok);
    expect(await renewed).toBe(credential);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, { headers }] = fetch.mock.calls[0];
    expect(String(url)).toBe("https://api.github.com/user");
    expect((headers as Headers).get("authorization")).toBe("Bearer gho_x");
  });

  it("is given up when GitHub refuses it again", async () => {
    await expect(renew(refused).renewed).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("is given up unasked once it has expired", async () => {
    const { fetch } = setup(ok);
    const expired = { ...credential, expiresAt: new Date(0) };
    await expect(Effect.runPromise(service.renew(expired))).rejects.toBeInstanceOf(
      CredentialRejected,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is kept when GitHub does not say", async () => {
    for (const answer of [
      async () => Response.json({ message: "Server Error" }, { status: 502 }),
      async () => Response.json({ message: "Requires authentication" }, { status: 401 }),
      async () => Promise.reject(new TypeError("fetch failed")),
    ])
      await expect(renew(answer).renewed).rejects.toBeInstanceOf(RenewalUnavailable);
  });

  it("asks once for each refused call, and leaves the connection working", async () => {
    const { db, close } = createTestDb();
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    registry.register({ ...oauthDescriptor("github"), custody: undefined });
    const { fetch } = setup(ok);
    // GitHub takes the token at /user and refuses it for the call.
    fetch.mockImplementation(async (url) => (url.pathname === "/user" ? ok() : refused()));
    const connection = await registry.giveGrant("github", undefined, "user", credential, {
      login: "octocat",
    });
    const args = { path: "/repos/o/r", method: "GET" };
    const call = () => connection.act!.callTool!("call", args);
    await expect(call()).rejects.toBeInstanceOf(CredentialRejected);
    await rs.waitFor(async () =>
      expect((await registry.grantOf(connection.id))?.lastRenewedAt).toBeDefined(),
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(call()).rejects.toBeInstanceOf(CredentialRejected);
    await rs.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(connection.state()).toBe("working");
    await registry.stopAll();
    expect(fetch).toHaveBeenCalledTimes(4);
    close();
  });
});
