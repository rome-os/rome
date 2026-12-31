import { getRequestListener } from "@hono/node-server";
import { afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { Effect, Result } from "effect";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import type { SetupForm } from "../setup/types.js";
import type { Credential } from "../types.js";
import { renewAccess } from "./credential.js";
import { signIn } from "./sign-in.js";
import { type StandInMcpServer, standInMcpServer, type StandInOptions } from "./stand-in-server.js";
import { heldAccount } from "../test-fixtures.js";

const RETURN_TO = "https://rome.test/callback";
// Rome's web server replaces the global `Response`, and does so here too.
beforeAll(() => void getRequestListener(() => new Response()));

let server: StandInMcpServer;
const start = async (options: StandInOptions) => {
  server = await standInMcpServer(options);
};
afterEach(() => server.close());

/** The person who signs in: whether they sign in where they can choose, the keys
 *  they paste, in order, and what the page sends back. */
function person({
  chooses = "yes",
  renewing = false,
  refused = false,
  adding = false,
  keys = [],
  returns = (page) => server.consent(page),
}: {
  chooses?: "yes" | "no";
  renewing?: boolean;
  refused?: boolean;
  adding?: boolean;
  keys?: string[];
  returns?: (page: string) => Record<string, string>;
} = {}) {
  const forms: (SetupForm & { error?: string })[] = [];
  const pages: string[] = [];
  const run = (address = server.address) =>
    Effect.runPromise(
      Effect.result(
        signIn(
          { address, returnTo: RETURN_TO },
          {
            prompt: (form) =>
              Effect.suspend((): Effect.Effect<Record<string, string>> => {
                forms.push(form);
                if (form.fields[0].name === "sign_in") return Effect.succeed({ sign_in: chooses });
                const key = keys.shift();
                return key === undefined ? Effect.never : Effect.succeed({ key });
              }),
            show: () => {},
            redirect: (page) =>
              Effect.sync(() => {
                pages.push(page);
                return returns(page);
              }),
          },
          {
            step: (_label, wait) => wait,
            renewing,
            refused,
            adding,
          },
        ),
      ),
    );
  return { run, forms, pages };
}

async function signedIn(who = person()) {
  const result = await who.run();
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
}

async function failureOf(who: ReturnType<typeof person>, address?: string) {
  const result = await who.run(address);
  if (Result.isSuccess(result)) throw new Error("it signed in");
  return result.failure.message;
}

const renewed = (credential: Credential) =>
  Effect.runPromise(Effect.result(renewAccess(heldAccount(credential))));

describe("a server without a sign-in", () => {
  it("connects at once, with its tools", async () => {
    await start({});
    const who = person();
    expect(await signedIn(who)).toMatchObject({
      credential: { material: {}, expiresAt: "never" },
      tools: [{ name: "search", annotations: { readOnlyHint: true } }, { name: "write" }],
    });
    expect([...who.forms, ...who.pages]).toEqual([]);
  });

  it("says so when the address is no MCP server, without the address", async () => {
    await start({});
    const why = await failureOf(person(), server.address.replace("/mcp", "/secret-key"));
    expect(why).toContain(`${server.host} answered, but Rome found no service to connect`);
    expect(why).not.toContain("secret-key");
  });

  it("does not blame the address when the server refuses access or connecting", async () => {
    await start({ signIn: "key" });
    const said = { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Plan too small" } };
    server.instead = ({ token }) => (token === "small" ? { status: 403, body: said } : undefined);
    const who = person({ keys: ["small", "the-key"] });
    await signedIn(who);
    expect(JSON.stringify(who.forms)).toContain(
      `${server.host} refused access. It answered \\"Plan too small\\". Check that your account or key may use it.`,
    );
    await start({});
    server.instead = ({ id }) => ({ status: 200, body: { ...said, id } });
    expect(await failureOf(person())).toBe(
      `${server.host} did not let Rome connect. It answered "Plan too small".`,
    );
  });

  it("says so when nothing answers", async () => {
    await start({});
    await server.close();
    expect(await failureOf(person())).toContain("could not reach");
    await start({});
  });
});

describe("a server with a sign-in page", () => {
  it("registers Rome, sends the person there and signs in with the code", async () => {
    await start({ signIn: "page" });
    const who = person();
    const { credential, tools } = await signedIn(who);
    const asked = new URL(who.pages[0]).searchParams;
    expect(asked.get("redirect_uri")).toBe(RETURN_TO);
    expect(asked.get("resource")).toBe(server.address);
    expect(asked.get("code_challenge_method")).toBe("S256");
    expect(asked.get("state")).toBeTruthy();
    expect(tools).toHaveLength(2);
    expect(credential.expiresAt).toBeInstanceOf(Date);
  });

  it("refuses a return from another authorization server", async () => {
    await start({ signIn: "page" });
    const who = person({
      returns: (page) => ({ ...server.consent(page), iss: "https://evil.test" }),
    });
    expect(await failureOf(who)).toBe(`The sign-in at ${server.host} could not be completed`);
  });

  it("says that the person declined", async () => {
    await start({ signIn: "page" });
    const who = person({ returns: () => ({ state: "s", error: "access_denied" }) });
    expect(await failureOf(who)).toBe(`The sign-in at ${server.host} was declined`);
  });

  it("asks for a key where Rome cannot register itself", async () => {
    await start({ signIn: "page" });
    server.registers = false;
    const who = person();
    void who.run();
    await expect.poll(() => who.forms.length).toBe(1);
    expect(who.pages).toEqual([]);
  });
});

describe("a server that works without a sign-in and offers one", () => {
  const fieldsAsked = ({ forms }: ReturnType<typeof person>) =>
    forms.map(({ fields }) => fields[0].name);

  it("signs in on its page when the person chooses to", async () => {
    await start({ signIn: "optional" });
    const who = person();
    const { credential, tools } = await signedIn(who);
    expect([fieldsAsked(who), who.pages.length, tools.length]).toEqual([["sign_in"], 1, 2]);
    expect(credential.material.accessToken).toBeTruthy();
    expect(server.requests.at(-1)?.token).toBe(credential.material.accessToken);
  });

  it("is used without one when the person chooses that", async () => {
    await start({ signIn: "optional" });
    const who = person({ chooses: "no" });
    expect(await signedIn(who)).toMatchObject({ credential: { material: {} } });
    expect([fieldsAsked(who), who.pages]).toEqual([["sign_in"], []]);
  });

  it("goes to the page at once when it refused what Rome had", async () => {
    await start({ signIn: "optional" });
    const who = person({ renewing: true, refused: true });
    expect((await signedIn(who)).credential.material.accessToken).toBeTruthy();
    expect([who.forms, who.pages.length]).toEqual([[], 1]);
  });

  it("goes to the page at once for another account, and adds none where there is no sign-in", async () => {
    await start({ signIn: "optional" });
    const who = person({ adding: true });
    expect((await signedIn(who)).credential.material.accessToken).toBeTruthy();
    expect([who.forms, who.pages.length]).toEqual([[], 1]);
    server.registers = false;
    expect(await failureOf(person({ adding: true }))).toBe(
      `${server.host} works without a sign-in, so it has no other account to add.`,
    );
  });

  it("does not ask when Rome cannot register itself there", async () => {
    await start({ signIn: "optional" });
    server.registers = false;
    for (const renewing of [false, true]) {
      const who = person({ renewing });
      expect(await signedIn(who)).toMatchObject({ credential: { material: {} } });
      expect([who.forms, who.pages]).toEqual([[], []]);
    }
  });

  it("does not ask when the sign-in is for another server on the host", async () => {
    await start({ signIn: "optional" });
    server.insteadOfSignIn = (path) =>
      path === "/.well-known/oauth-protected-resource"
        ? {
            status: 200,
            body: { resource: server.address, authorization_servers: [`http://${server.host}`] },
          }
        : undefined;
    const who = person();
    const other = server.address.replace(/mcp$/, "mcp-two");
    expect(Result.isSuccess(await who.run(other))).toBe(true);
    expect(who.forms).toEqual([]);
  });

  it.each([
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
  ])("keeps a reconnect from losing the sign-in while %s is down", async (down) => {
    await start({ signIn: "optional" });
    server.insteadOfSignIn = (path) => (path === down ? { status: 503 } : undefined);
    expect(await failureOf(person({ renewing: true }))).toBe(
      `The sign-in at ${server.host} cannot be reached now. Try again later.`,
    );
    const first = await signedIn();
    expect(first).toMatchObject({ credential: { material: {} } });
    expect(first.open).toBeUndefined();
  });

  it("asks for no key when it refuses to register Rome", async () => {
    await start({ signIn: "optional" });
    server.insteadOfSignIn = (path) => (path === "/register" ? { status: 403 } : undefined);
    for (const refused of [false, true]) {
      const who = person({ renewing: refused, refused });
      expect(await failureOf(who)).toBe(
        `${server.host} did not let Rome sign in. Try again later.`,
      );
      expect(fieldsAsked(who)).toEqual(refused ? [] : ["sign_in"]);
    }
  });
});

describe("a server with a key", () => {
  it("asks again until the server takes the key", async () => {
    await start({ signIn: "key" });
    const who = person({ keys: ["wrong", ` Bearer ${server.key} `] });
    const { credential, tools } = await signedIn(who);
    expect(who.forms.map(({ error }) => error)).toEqual([
      undefined,
      `${server.host} refused this key. Copy the whole key and paste it again.`,
    ]);
    expect(tools).toHaveLength(2);
    expect(server.requests.at(-1)?.token).toBe(server.key);
    expect(Result.isFailure(await renewed(credential))).toBe(true);
  });
});

describe("a renewal", () => {
  it("gives a working credential that renews again", async () => {
    await start({ signIn: "page" });
    const { credential } = await signedIn();
    const first = Result.getOrThrow(await renewed(credential));
    const second = Result.getOrThrow(await renewed(first));
    expect(second.material.accessToken).not.toBe(credential.material.accessToken);
    expect(second.expiresAt).toBeInstanceOf(Date);
  });

  it("works at a server that gives a refresh token only for offline_access", async () => {
    await start({ signIn: "page" });
    server.refreshNeedsScope = true;
    const { credential } = await signedIn();
    server.refuseTokens();
    const again = await renewed(credential);
    expect(Result.isSuccess(again) && again.success.material.refreshToken).toBeTruthy();
  });

  it("is refused once the person took the access back", async () => {
    await start({ signIn: "page" });
    const { credential } = await signedIn();
    server.revoke();
    const result = await renewed(credential);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(CredentialRejected);
  });

  it("says nothing about the credential when the server is out of order", async () => {
    await start({ signIn: "page" });
    const { credential } = await signedIn();
    server.insteadOfSignIn = (path) =>
      path === "/token" ? { status: 503, body: "down" } : undefined;
    const result = await renewed(credential);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(RenewalUnavailable);
  });

  it("is not tried ahead of time for a token that cannot be renewed", async () => {
    await start({ signIn: "page" });
    server.refreshes = false;
    const { credential } = await signedIn();
    expect(credential.expiresAt).toBe("never");
    const result = await renewed(credential);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(CredentialRejected);
  });
});
