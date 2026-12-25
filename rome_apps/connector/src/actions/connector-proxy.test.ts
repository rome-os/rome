import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

// Composio is reached through core's `core:composio` action; fake its proxy op
// so the response mapping can be exercised as a black box (given an upstream
// response, assert the action result).
const composioProxy = rs.fn();

const { createAction } = await import("./connector-proxy/index.js");

const config: ActionConfig = {
  name: "connector_proxy",
  type: "custom",
  description: "connector_proxy",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "write",
};
const runAction = rs.fn();
const deps = { appContext: { db: {}, runAction } } as unknown as AppActionRuntimeDeps;

const run = (input: Record<string, unknown>) => createAction(config, deps).execute(input);

beforeEach(() => {
  rs.clearAllMocks();
  runAction.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name === "core:composio" && args.op === "proxy") {
      try {
        return { status: "ok", data: await composioProxy(args) };
      } catch (error) {
        return { status: "error", error: (error as Error).message };
      }
    }
    return {
      status: "error",
      error: "gmail_not_connected: No Google connection.",
    };
  });
});

// path-only call: linear's default host (api.linear.app) is filled in by Rome, so
// the assembled endpoint is https://api.linear.app/graphql.
const linearCall = {
  toolkit: "linear",
  path: "/graphql",
  method: "POST",
  body: { query: "{ viewer { id } }" },
};

describe("connector_proxy response mapping", () => {
  it("returns the provider's status, body, and headers as data on a 2xx", async () => {
    composioProxy.mockResolvedValueOnce({
      status: 200,
      data: { data: { viewer: { id: "u_1" } } },
      headers: { "content-type": "application/json" },
    });
    const result = await run(linearCall);
    expect(result).toMatchObject({
      status: "ok",
      data: {
        status: 200,
        data: { data: { viewer: { id: "u_1" } } },
        headers: { "content-type": "application/json" },
      },
    });
  });

  it("forwards query + headers to the proxy (the injection-safe path for dynamic values)", async () => {
    let received: unknown;
    composioProxy.mockImplementationOnce(async (args: unknown) => {
      received = args;
      return { status: 200, data: {}, headers: {} };
    });
    await run({
      toolkit: "linear",
      path: "/graphql",
      method: "GET",
      query: { profile: "a&b=c" },
      headers: { "X-Trace": "1" },
    });
    expect(received).toMatchObject({
      endpoint: "https://api.linear.app/graphql",
      query: { profile: "a&b=c" },
      headers: { "X-Trace": "1" },
    });
  });

  // Google Calendar's flags (singleEvents, showDeleted, …) are booleans, and an
  // agent naturally writes them as JSON booleans. The client serializes them.
  it.each([true, false])("accepts a boolean query value (singleEvents: %s)", async (flag) => {
    let received: unknown;
    composioProxy.mockImplementationOnce(async (args: unknown) => {
      received = args;
      return { status: 200, data: {}, headers: {} };
    });
    const result = await run({
      toolkit: "googlecalendar",
      path: "/calendar/v3/calendars/primary/events",
      method: "GET",
      query: { singleEvents: flag, maxResults: 10 },
    });
    expect(result.status).toBe("ok");
    expect(received).toMatchObject({ query: { singleEvents: flag, maxResults: 10 } });
  });

  it("rejects a non-scalar query value before loading the client", async () => {
    const result = await run({
      toolkit: "googlecalendar",
      path: "/calendar/v3/calendars/primary/events",
      method: "GET",
      query: { singleEvents: { value: true } },
    });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/query\.singleEvents/),
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });

  it("fills in the toolkit's default host when host is omitted (path-only call)", async () => {
    let received: { endpoint?: string } | undefined;
    composioProxy.mockImplementationOnce(async (args: { endpoint?: string }) => {
      received = args;
      return { status: 200, data: {}, headers: {} };
    });
    // Stripe is Composio-managed (not Rome-managed), so the call goes through the
    // Composio proxy with Rome filling in api.stripe.com.
    await run({ toolkit: "stripe", path: "/v1/balance", method: "GET" });
    expect(received?.endpoint).toBe("https://api.stripe.com/v1/balance");
  });

  it("uses an explicit host override to reach a provider's non-default host", async () => {
    let received: { endpoint?: string } | undefined;
    composioProxy.mockImplementationOnce(async (args: { endpoint?: string }) => {
      received = args;
      return { status: 200, data: {}, headers: {} };
    });
    // Dropbox content lives on content.dropboxapi.com, not the default
    // api.dropboxapi.com — still within the dropboxapi.com allowlist, so it's allowed.
    await run({
      toolkit: "dropbox",
      host: "content.dropboxapi.com",
      path: "/2/files/download",
      method: "POST",
      body: {},
    });
    expect(received?.endpoint).toBe("https://content.dropboxapi.com/2/files/download");
  });

  it("requires an explicit host for a per-connection toolkit (Supabase)", async () => {
    // Supabase has no default host (per-project `<ref>.supabase.co`), so a
    // path-only call is refused before any network/credential use.
    const result = await run({ toolkit: "supabase", path: "/rest/v1/orders", method: "GET" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
    expect(result.error).toMatch(/host/);
  });

  it("fails closed when the provider rejects the request (non-2xx -> action error)", async () => {
    composioProxy.mockResolvedValueOnce({
      status: 401,
      data: { error: "invalid token" },
      headers: {},
    });
    const result = await run(linearCall);
    // The point of fail-closed: a 401 must NOT read as ok with a nested error body.
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/401/);
    expect(result.error).toMatch(/invalid token/);
  });

  it("fails closed when the toolkit is not connected", async () => {
    composioProxy.mockRejectedValueOnce(
      new Error("composio_not_connected: linear has no active account."),
    );
    const result = await run(linearCall);
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringMatching(/connector_connect/),
    });
  });

  // The endpoint carries the connection's live OAuth credential to whatever host
  // it names, so an off-provider host is credential theft, not just SSRF. A
  // caller-supplied `host` is the only way to name a host now, so these drive the
  // bad host through `host`. Each rejection happens before Composio is asked,
  // so a "Refusing to proxy" error proves the host never reached the credential.
  it("refuses a full URL supplied as the path", async () => {
    const result = await run({ ...linearCall, path: "https://evil.example.com/graphql" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
    expect(result.error).toMatch(/full URL/);
  });

  it("refuses an off-provider host for the toolkit (credential exfiltration)", async () => {
    const result = await run({ ...linearCall, host: "evil.example.com" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
    expect(result.error).toMatch(/evil\.example\.com/);
  });

  it("refuses a userinfo-trick host that resolves off-provider", async () => {
    const result = await run({ ...linearCall, host: "api.linear.app@evil.example.com" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
  });

  it("refuses a subdomain-suffix spoof of the provider domain", async () => {
    const result = await run({ ...linearCall, host: "api.linear.app.evil.com" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
  });

  it("allows a legitimate provider subdomain (googlecalendar → *.googleapis.com)", async () => {
    composioProxy.mockResolvedValueOnce({
      status: 200,
      data: { items: [] },
      headers: {},
    });
    const result = await run({
      toolkit: "googlecalendar",
      path: "/calendar/v3/users/me/calendarList",
      method: "GET",
    });
    expect(result).toMatchObject({ status: "ok", data: { data: { items: [] } } });
  });

  it("hands a GitHub call to core, and answers as before", async () => {
    runAction.mockResolvedValueOnce({
      status: "ok",
      data: { status: 200, data: { login: "octocat" }, headers: { a: "b" } },
    });
    const result = await run({
      toolkit: "github",
      path: "/user",
      method: "GET",
      query: { page: 2 },
    });
    expect(runAction).toHaveBeenCalledWith("github:call", {
      path: "/user",
      method: "GET",
      host: "api.github.com",
      query: { page: 2 },
    });
    expect(result).toEqual({
      status: "ok",
      data: { status: 200, data: { login: "octocat" }, headers: { a: "b" } },
    });
  });

  it("passes on core's word that GitHub is not connected", async () => {
    const refusal = { status: "error", error: "github_not_connected: connection_required {}" };
    runAction.mockResolvedValueOnce(refusal);
    expect(await run({ toolkit: "github", path: "/user", method: "GET" })).toEqual(refusal);
  });

  it("fails closed when GitHub rejects the request (non-2xx -> action error)", async () => {
    runAction.mockResolvedValueOnce({
      status: "ok",
      data: { status: 404, data: { message: "Not Found" }, headers: {} },
    });
    const result = await run({ toolkit: "github", path: "/repos/o/missing", method: "GET" });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/404/);
    expect(result.error).toMatch(/Not Found/);
  });

  it("refuses an off-provider host for GitHub before core is asked", async () => {
    const result = await run({
      toolkit: "github",
      host: "evil.example.com",
      path: "/user",
      method: "GET",
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
    expect(runAction).not.toHaveBeenCalled();
  });

  it("refuses an off-provider host for Slack before asking the Slack app", async () => {
    const result = await run({
      toolkit: "slack",
      host: "evil.example.com",
      path: "/api/auth.test",
      method: "POST",
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/Refusing to proxy/);
  });
});

describe("connector_proxy when core refuses the Composio call", () => {
  it("says Composio is unavailable when Rome cannot reach it", async () => {
    composioProxy.mockRejectedValueOnce(
      new Error("composio_unavailable: This Rome is not linked to Rome Cloud."),
    );
    const result = await run(linearCall);
    expect(result).toMatchObject({
      status: "error",
      error: "Composio is unavailable: This Rome is not linked to Rome Cloud.",
    });
  });

  it("keeps the generic error for any other failure", async () => {
    composioProxy.mockRejectedValueOnce(new Error("composio_rate_limited: Slow down."));
    const result = await run(linearCall);
    expect(result).toMatchObject({
      status: "error",
      error: "Composio proxy call failed: Slow down.",
    });
  });
});

describe("Shopify through core", () => {
  const input = {
    toolkit: "shopify",
    path: "/admin/api/2026-10/graphql.json",
    method: "POST",
    body: { query: "{ shop { name } }" },
  };

  it("hands the call to the connected store's tool and returns its reply", async () => {
    const reply = { status: 200, data: { data: { shop: { name: "Acme" } } }, headers: { a: "b" } };
    runAction.mockResolvedValueOnce({ status: "ok", data: reply });
    expect(await run({ ...input, host: "https://ACME.myshopify.com/", query: { a: 1 } })).toEqual({
      status: "ok",
      data: reply,
    });
    expect(runAction).toHaveBeenCalledWith(
      "shopify:call",
      { path: input.path, method: "POST", body: input.body, query: { a: 1 } },
      { account: "acme.myshopify.com" },
    );
    expect(composioProxy).not.toHaveBeenCalled();
  });

  it("returns core's error as it is, and never falls back to Composio", async () => {
    const refusal = { status: "error", error: "shopify_not_connected: connection_required {}" };
    runAction.mockResolvedValueOnce(refusal);
    expect(await run(input)).toEqual(refusal);
    expect(composioProxy).not.toHaveBeenCalled();
  });
});

describe("Rome-managed Gmail routing", () => {
  const input = { toolkit: "gmail", path: "/gmail/v1/users/me/messages", method: "GET" };
  it("uses Core without Composio sign-in or sharing the Google credential", async () => {
    const managed = {
      status: "ok",
      data: { status: 200, data: { messages: [] } },
    };
    runAction.mockResolvedValueOnce(managed);
    expect(await run(input)).toEqual(managed);
    expect(runAction).toHaveBeenCalledWith("gmail:read", {
      path: input.path,
      method: "GET",
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("passes mutations to Core's fail-closed gate, never to Composio while connected", async () => {
    runAction.mockResolvedValue({
      status: "error",
      error: "must be GET: this tool only reads.",
    });
    expect(
      await run({
        ...input,
        method: "POST",
        body: { raw: "mime" },
        headers: { "X-HTTP-Method-Override": "DELETE" },
      }),
    ).toMatchObject({ status: "error" });
    expect(runAction).toHaveBeenCalledWith(
      "gmail:read",
      expect.objectContaining({
        method: "POST",
        body: { raw: "mime" },
        headers: { "X-HTTP-Method-Override": "DELETE" },
      }),
    );
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("refuses another Google host before Core is asked", async () => {
    expect(await run({ ...input, host: "storage.googleapis.com" })).toMatchObject({
      status: "error",
      error: expect.stringContaining("not storage.googleapis.com"),
    });
    expect(runAction).not.toHaveBeenCalled();
  });
  it("does not silently switch mailboxes on a broken Google grant", async () => {
    runAction.mockResolvedValueOnce({ status: "error", error: "Gmail connection unavailable." });
    expect(await run(input)).toMatchObject({ status: "error" });
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("answers core's not-connected reply when no Gmail is connected, never reaching Composio", async () => {
    expect(await run(input)).toEqual({
      status: "error",
      error: "gmail_not_connected: No Google connection.",
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });
});

describe("Rome-managed Outlook routing", () => {
  const input = { toolkit: "outlook", path: "/v1.0/me/messages", method: "GET" };
  it("uses Core without Composio sign-in or sharing the Outlook credential", async () => {
    const managed = {
      status: "ok",
      data: { status: 200, data: { value: [] } },
    };
    runAction.mockResolvedValueOnce(managed);
    expect(await run(input)).toEqual(managed);
    expect(runAction).toHaveBeenCalledWith("outlook:read", {
      path: input.path,
      method: "GET",
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("does not silently switch mailboxes on a broken Outlook grant", async () => {
    runAction.mockResolvedValueOnce({
      status: "error",
      error: "Outlook connection is unavailable.",
    });
    expect(await run(input)).toMatchObject({ status: "error" });
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("routes every mail path variant to core, never to Composio", async () => {
    runAction.mockResolvedValue({ status: "error", error: "Only Outlook mail GETs are allowed." });
    for (const path of [
      "/v1.0/me",
      "/v1.0/me/sendMail",
      "/v1.0/me/MailFolders/inbox/messages",
      "/beta/me/messages",
      "/v1.0/me/messages?$top=5",
      " /v1.0/me/messages ",
      "/v1.0/me/mailFolders('Inbox')/messages",
      "/v1.0/users/someone@example.com/messages",
      "/v1.0/me/%6Dessages",
      "/v1.0/me/microsoft.graph.sendMail",
      "/v1.0/$batch",
    ]) {
      runAction.mockClear();
      await run({ ...input, path });
      expect(runAction).toHaveBeenCalledWith("outlook:read", expect.objectContaining({ path }));
    }
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("refuses calendar, contacts and other Graph calls, with no Composio to fall back on", async () => {
    for (const path of ["/v1.0/me/events", "/v1.0/me/contacts", "/v1.0/me/messagesExtra"]) {
      const result = await run({ ...input, path });
      expect(result).toMatchObject({ status: "error" });
      expect((result as { error: string }).error).toContain("mail only");
    }
    expect(runAction).not.toHaveBeenCalled();
    expect(composioProxy).not.toHaveBeenCalled();
  });
  it("refuses another host in place of leaving it out", async () => {
    for (const host of ["graph.microsoft.com:8443", "foo.graph.microsoft.com"]) {
      expect(await run({ ...input, host })).toMatchObject({
        status: "error",
        error: expect.stringContaining(`not ${host}`),
      });
    }
    expect(runAction).not.toHaveBeenCalled();
  });
  it("answers core's not-connected reply without reaching Composio", async () => {
    const notConnected = {
      status: "error",
      error: "outlook_not_connected: Outlook is not connected.",
    };
    runAction.mockResolvedValueOnce(notConnected);
    expect(await run(input)).toEqual(notConnected);
    expect(composioProxy).not.toHaveBeenCalled();
  });
});

describe("Notion routing", () => {
  const PAGE = "0123456789abcdef0123456789abcdef";
  it("uses core without Composio, keeps the version header's name and drops Content-Type", async () => {
    const managed = { status: "ok", data: { status: 200, data: {} } };
    runAction.mockResolvedValueOnce(managed);
    expect(
      await run({
        toolkit: "notion",
        path: `/v1/blocks/${PAGE}/children?page_size=50`,
        method: "GET",
        query: { start_cursor: "c1" },
        headers: { "notion-version": "2022-06-28", "Content-Type": "application/json" },
      }),
    ).toEqual(managed);
    expect(runAction).toHaveBeenCalledWith("notion:call", {
      path: `/v1/blocks/${PAGE}/children`,
      method: "GET",
      query: { page_size: "50", start_cursor: "c1" },
      headers: { "Notion-Version": "2022-06-28" },
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });

  it("sends no headers when Content-Type was the only one", async () => {
    runAction.mockResolvedValueOnce({ status: "ok", data: { status: 200, data: {} } });
    await run({
      toolkit: "notion",
      path: "/v1/search",
      method: "POST",
      body: {},
      headers: { "content-type": "application/json" },
    });
    expect(runAction.mock.calls.at(-1)?.[1]).not.toHaveProperty("headers");
  });

  it("does not switch to Composio on a broken grant or an approval-gated call", async () => {
    for (const error of [
      "notion_connection_broken: The Notion connection is unavailable.",
      "notion_approval_required: Use notion:write.",
    ]) {
      runAction.mockResolvedValueOnce({ status: "error", error });
      expect(
        await run({ toolkit: "notion", path: `/v1/blocks/${PAGE}`, method: "DELETE" }),
      ).toEqual({ status: "error", error });
    }
    expect(composioProxy).not.toHaveBeenCalled();
  });

  it("answers how to connect Notion, never through Composio, when it is not connected", async () => {
    const error =
      'notion_not_connected: connection_required {"kind":"notion","service":"Notion","state":"not_connected","connect":"connect_service"} Notion is not connected.';
    runAction.mockResolvedValueOnce({ status: "error", error });
    expect(await run({ toolkit: "notion", path: "/v1/search", method: "POST", body: {} })).toEqual({
      status: "error",
      error,
    });
    expect(composioProxy).not.toHaveBeenCalled();
  });
});

describe("connector_proxy on one of several accounts", () => {
  const calls = [
    ["github", "/user", "github:call"],
    ["slack", "/api/conversations.list", "slack:list_channels"],
    ["notion", "/v1/users/me", "notion:call"],
    ["gmail", "/gmail/v1/users/me/profile", "gmail:read"],
    ["outlook", "/v1.0/me", "outlook:read"],
    ["shopify", "/admin/api/2026-10/shop.json", "shopify:call"],
  ] as const;

  it.each(calls)("calls %s as the account named", async (toolkit, path, action) => {
    await run({ toolkit, path, method: "GET", account: "yu@acme.com" });
    expect(runAction).toHaveBeenCalledWith(action, expect.anything(), { account: "yu@acme.com" });
  });

  it("refuses a host and an account that name different stores, and calls neither", async () => {
    const input = {
      toolkit: "shopify",
      path: "/admin/api/2026-10/shop.json",
      method: "GET",
      host: "globex.myshopify.com",
    } as const;
    const result = await run({ ...input, account: "acme.myshopify.com" });
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/globex.*acme/) });
    expect(runAction).not.toHaveBeenCalled();

    await run({ ...input, account: "Globex.myshopify.com" });
    expect(runAction).toHaveBeenCalledWith("shopify:call", expect.anything(), {
      account: "globex.myshopify.com",
    });
  });

  it("refuses an account for a toolkit that has one, and calls nothing", async () => {
    const result = await run({ ...linearCall, account: "yu@acme.com" });
    expect(result).toMatchObject({ status: "error", error: expect.stringMatching(/without it/) });
    expect(runAction).not.toHaveBeenCalled();
  });

  it("says that the account of a call is among its arguments", () => {
    expect(createAction(config, deps).inputSchema).toMatchObject({
      properties: { account: { "x-account-of": "toolkit" } },
    });
  });
});
