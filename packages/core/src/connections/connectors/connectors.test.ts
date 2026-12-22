// What the layers above a connector rely on, checked for a service Rome builds
// in (Gmail) and for a remote MCP server alike. Both run for real: the ledger,
// the setup, the names, and a server that answers over HTTP.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { hashArgs } from "../../apps/actions/replay.js";
import { createTestDb } from "../../test/db.js";
import { withForwardedApprovalId } from "../approved-send.js";
import { MCP_KIND, mcpDescriptor } from "../mcp/descriptor.js";
import { type IssueServer, startIssueServer } from "../mcp/test-server.js";
import { makeOAuthProviderDescriptor } from "../oauth/descriptor.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import type { SetupForm } from "../setup/types.js";
import { Connectors } from "./connectors.js";
import { ConnectorNames } from "./names.js";

const SCOPES = ["gmail.readonly", "gmail.send"].map(
  (scope) => `https://www.googleapis.com/auth/${scope}`,
);
const servers: IssueServer[] = [];
const closing: (() => void)[] = [];
/** The mail each Gmail token sent. */
let sent: { token: string; body: string }[] = [];
let refuseGmail = false;

beforeEach(() => {
  sent = [];
  refuseGmail = false;
  const real = globalThis.fetch;
  rs.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!url.hostname.endsWith("googleapis.com")) return real(input, init);
    if (refuseGmail) return new Response(null, { status: 401 });
    const token = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
    if (url.pathname.endsWith("/profile"))
      return Response.json({ emailAddress: `${token}@example.com` });
    sent.push({ token, body: String(init?.body) });
    return Response.json({ id: "sent" });
  });
});
afterEach(async () => {
  rs.unstubAllGlobals();
  for (const close of closing.splice(0)) close();
  for (const server of servers.splice(0)) await server.close();
});

async function serve(options?: Parameters<typeof startIssueServer>[0]) {
  const server = await startIssueServer(options);
  servers.push(server);
  return server;
}

function rome() {
  const { db, close } = createTestDb();
  closing.push(close);
  const actions = new ActionRegistryImpl();
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  const approvals = new Set<string>();
  const connectors = new Connectors({
    registry,
    actions,
    names: new ConnectorNames(db),
    publish: () => {},
    claimApproval: async (id, action, argsHash) => approvals.delete(`${id} ${action} ${argsHash}`),
  });
  const mcp = mcpDescriptor({
    callbackUrl: () => "http://127.0.0.1:1/callback",
    names: async () =>
      Promise.all(
        registry
          .find(MCP_KIND)
          .map(async ({ id }) => String((await registry.grantOf(id))?.profile?.name)),
      ),
    toolsChanged: () => void connectors.sync(),
  });
  registry.register(mcp);
  registry.register(makeOAuthProviderDescriptor("google"));

  const gmail = async (who: string) => {
    const connection = await registry.giveGrant(
      "google",
      undefined,
      "user",
      { material: { accessToken: who }, expiresAt: "never" },
      { subject: who, email: `${who}@example.com`, scopes: SCOPES },
      { newConnection: true },
    );
    await connectors.sync();
    return connection.id;
  };
  /** Connects as a guardian does: answers each form, and signs in as `person`. */
  const server = async (
    url: string,
    { person = "work", key = "secret-key" }: { person?: string; key?: string } = {},
  ) => {
    const forms: (SetupForm & { error?: string })[] = [];
    const grant = await mcp.auth.setup!(
      {
        prompt: async (form) => {
          forms.push(form);
          if (forms.length > 4) throw new Error(form.error);
          return { url, key };
        },
        show: () => {},
        redirect: async (page) => {
          const back = await fetch(`${page}&person=${person}`, { redirect: "manual" });
          return Object.fromEntries(new URL(back.headers.get("location")!).searchParams);
        },
      },
      {
        step: (_label, run) => run(new AbortController().signal),
        signal: new AbortController().signal,
      },
    );
    const connection = await registry.giveGrant(
      MCP_KIND,
      undefined,
      "server",
      grant.credential,
      grant.profile,
      { newConnection: true },
    );
    await connectors.sync();
    return { id: connection.id, forms };
  };
  const run = (name: string, args: Record<string, unknown> = {}) =>
    actions.get(name)!.execute(args, {} as never);
  const approve = (name: string, args: Record<string, unknown>) =>
    approvals.add(`yes ${name} ${hashArgs(args)}`);
  const names = () => [...connectors.actionNames].sort();
  return { registry, connectors, actions, gmail, server, run, approve, names };
}

describe("two accounts of one service", () => {
  it("Gmail: each has its own tools, and a send leaves from the one it names", async () => {
    const { gmail, run, approve, names, actions } = rome();
    await gmail("home");
    await gmail("work");
    expect(names().filter((name) => name.endsWith(":send"))).toEqual([
      "gmail-work-example-com:send",
      "gmail:send",
    ]);
    const mail = { to: ["x@example.com"], subject: "Hi", body: "Hello" };
    const name = "gmail-work-example-com:send";
    expect(await actions.get(name)!.preview!(mail)).toMatchObject({
      fields: expect.arrayContaining([{ label: "From", value: "work@example.com" }]),
    });
    approve(name, mail);
    // The approval of one account's send is not one of the other's.
    expect(await withForwardedApprovalId("yes", () => run("gmail:send", mail))).toMatchObject({
      status: "error",
    });
    expect(await withForwardedApprovalId("yes", () => run(name, mail))).toMatchObject({
      status: "ok",
    });
    expect(sent.map(({ token }) => token)).toEqual(["work"]);
  });

  it("MCP: one address connects twice, each signed in as someone else", async () => {
    const issues = await serve();
    const { server, run, names, connectors } = rome();
    await server(issues.url, { person: "work" });
    await server(issues.url, { person: "home" });
    expect(connectors.list().map(({ account }) => account)).toEqual(["Linear", "Linear 2"]);
    expect(names()).toEqual([
      "linear-2:create_issue",
      "linear-2:list_issues",
      "linear:create_issue",
      "linear:list_issues",
    ]);
    await run("linear-2:create_issue", { title: "HOME-2 Paint" });
    expect(await run("linear:list_issues")).toEqual({
      status: "ok",
      data: "ROM-1 Ship the release",
    });
    expect(await run("linear-2:list_issues")).toEqual({
      status: "ok",
      data: "HOME-1 Fix the bike\nHOME-2 Paint",
    });
  });
});

describe("an account keeps its tools' names", () => {
  it("gets them back when it is connected again, and no other account takes them", async () => {
    const { gmail, registry, connectors } = rome();
    const home = await gmail("home");
    await registry.disconnect(home);
    await connectors.sync();
    expect(connectors.list()).toEqual([]);
    const work = await gmail("work");
    expect(connectors.of(work)!.prefix).toBe("gmail-work-example-com");
    expect(connectors.of(await gmail("home"))!.prefix).toBe("gmail");
  });

  it("does not hand them to a server that cannot say who is signed in", async () => {
    const issues = await serve();
    const { server, registry, connectors } = rome();
    const { id } = await server(issues.url);
    await registry.disconnect(id);
    await connectors.sync();
    await server(issues.url, { person: "home" });
    expect(connectors.list().map(({ prefix }) => prefix)).toEqual(["linear-2"]);
  });
});

describe("a sign-in that ended", () => {
  it.each(["Gmail", "MCP"])("%s: the tools stay and say to sign in again", async (which) => {
    const { gmail, server, run, names } = rome();
    if (which === "Gmail") await gmail("home");
    else {
      const issues = await serve();
      await server(issues.url);
      issues.revoke();
    }
    refuseGmail = true;
    const [name, args] =
      which === "Gmail"
        ? ["gmail:read", { path: "/gmail/v1/users/me/profile" }]
        : ["linear:list_issues", {}];
    const before = names();
    await run(name as string, args as Record<string, unknown>);
    await rs.waitFor(async () =>
      expect(await run(name as string, args as Record<string, unknown>)).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^connection_broken: connection_required/),
      }),
    );
    expect(names()).toEqual(before);
  });

  it("MCP: an expired access token renews without the guardian", async () => {
    const issues = await serve();
    const { server, run } = rome();
    await server(issues.url);
    issues.expireTokens();
    expect(await run("linear:list_issues")).toMatchObject({
      error: expect.stringContaining("did not run"),
    });
    await rs.waitFor(async () =>
      expect(await run("linear:list_issues")).toMatchObject({ status: "ok" }),
    );
    expect(issues.registrations).toBe(1);
  });
});

describe("connecting a remote MCP server", () => {
  it("needs only the address when the server has no sign-in", async () => {
    const issues = await serve({ signIn: "none" });
    const { server, run } = rome();
    const { forms } = await server(issues.url);
    expect(forms.map(({ id }) => id)).toEqual(["mcp.address"]);
    expect(await run("linear:list_issues")).toMatchObject({ status: "ok" });
  });

  it("asks for a key when Rome cannot open a sign-in page", async () => {
    const issues = await serve({ signIn: "key" });
    const { server, run } = rome();
    const { forms } = await server(issues.url);
    expect(forms.map(({ id }) => id)).toEqual(["mcp.address", "mcp.key"]);
    expect(await run("linear:list_issues")).toMatchObject({ status: "ok" });
  });

  it("asks for the address again when nothing answers there", async () => {
    const { server } = rome();
    await expect(server("http://127.0.0.1:9/mcp")).rejects.toThrow(/No MCP server answered/);
    await expect(server("http://example.com/mcp")).rejects.toThrow(/starts with https/);
  });
});
