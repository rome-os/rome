import { getRequestListener } from "@hono/node-server";
import { afterEach, beforeAll, describe, expect, it } from "@rstest/core";
import { Effect, Result } from "effect";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import type { SetupForm } from "../setup/types.js";
import type { Credential } from "../types.js";
import { renew } from "./credential.js";
import { signIn } from "./sign-in.js";
import { type StandInMcpServer, standInMcpServer, type StandInOptions } from "./stand-in-server.js";

const RETURN_TO = "https://rome.test/callback";
// Rome's web server replaces the global `Response`, and does so here too.
beforeAll(() => void getRequestListener(() => new Response()));

let server: StandInMcpServer;
const start = async (options: StandInOptions) => {
  server = await standInMcpServer(options);
};
afterEach(() => server.close());

/** The person who signs in: the keys they paste, in order, and what the page
 *  sends back. */
function person({
  keys = [],
  returns = (page) => server.consent(page),
}: {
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
              Effect.suspend(() => {
                forms.push(form);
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
          { step: (_label, wait) => wait },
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
  Effect.runPromise(Effect.result(renew({ address: server.address, credential })));

describe("a server without a sign-in", () => {
  it("connects at once, with its tools and its own name", async () => {
    await start({});
    const who = person();
    expect(await signedIn(who)).toMatchObject({
      credential: { material: {}, expiresAt: "never" },
      reportedName: "stand-in",
      tools: [{ name: "search", annotations: { readOnlyHint: true } }, { name: "write" }],
    });
    expect([...who.forms, ...who.pages]).toEqual([]);
  });

  it("says so when the address is no MCP server, without the address", async () => {
    await start({});
    const why = await failureOf(person(), server.address.replace("/mcp", "/secret-key"));
    expect(why).toBe(`${server.host} cannot be used as an MCP server: it answered HTTP 404`);
  });

  it("says so when nothing answers", async () => {
    await start({});
    await server.close();
    expect(await failureOf(person())).toContain("ECONNREFUSED");
    await start({});
  });
});

describe("a server with a sign-in page", () => {
  it("registers Rome, sends the person there and signs in with the code", async () => {
    await start({ signIn: "page" });
    const who = person();
    const { credential, tools, onPage } = await signedIn(who);
    expect(onPage).toBe(true);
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

describe("a server with a key", () => {
  it("asks again until the server takes the key", async () => {
    await start({ signIn: "key" });
    const who = person({ keys: ["wrong", ` ${server.key} `] });
    const { credential, tools } = await signedIn(who);
    expect(who.forms.map(({ error }) => error)).toEqual([
      undefined,
      `${server.host} refused this key`,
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
    server.insteadOfToken = () => ({ status: 503, body: "down" });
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
