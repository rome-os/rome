import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { createTestDb } from "../../test/db.js";
import { makeOAuthProviderSetup } from "../oauth/descriptor.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { accessFromBundle, importProviderBundle } from "../providers-import.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import type { Person as AtThePage, SignIn } from "../setup/types.js";
import type { Account } from "../types.js";

const fetch = rs.fn();
const closes: (() => void)[] = [];
beforeEach(() => {
  rs.stubGlobal("fetch", fetch);
});
afterEach(() => {
  rs.unstubAllGlobals();
  fetch.mockReset();
  for (const close of closes.splice(0)) close();
});

const YU = { subject: "s", displayName: "Yu" };
const ACCOUNT = { id: "s", name: "yu@example.com", displayName: "Yu", email: "yu@example.com" };

type Person = { subject: string; displayName?: string; email?: string };

const setup = (person: Person) =>
  Effect.scoped(
    makeOAuthProviderSetup("microsoft", {
      beginRedirect: async () => "https://broker.example/authorize",
      redeem: async (_handoff, _state, held, signal) =>
        (await accessFromBundle("microsoft", { accessToken: "token" }, person, held, signal))!,
    })(
      {
        show: () => {},
        step: (wait: unknown) => wait,
        redirect: () => Effect.succeed({ handoff: "h", state: "s" }),
      } as unknown as AtThePage,
      { held: async () => [] } satisfies SignIn,
    ),
  );

/** What Rome keeps of an account, for each way a sign-in is finished. */
const FINISHES: [string, (person: Person) => Promise<Account | undefined>][] = [
  ["its setup", async (person) => (await Effect.runPromise(setup(person))).access.account],
  [
    "a redeem, as after a restart",
    async (person) => {
      const test = createTestDb();
      closes.push(test.close);
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(test.db),
      });
      registry.register(oauthDescriptor("microsoft"), { savedAs: "microsoft" });
      await importProviderBundle(registry, "microsoft", { accessToken: "token" }, person);
      return registry.find("microsoft")[0].account;
    },
  ],
];

it.each(
  FINISHES,
)("a sign-in without an email, finished by %s, keeps the mailbox's own address or fails", async (_by, finish) => {
  fetch.mockResolvedValueOnce(Response.json({ mail: null, userPrincipalName: "Yu@Example.com" }));
  expect(await finish(YU)).toEqual(ACCOUNT);
  fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(finish(YU)).rejects.toThrow("did not say which address");
  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await expect(finish(YU)).rejects.toThrow("did not say which address");
});

it.each(FINISHES)("a sign-in with an email, finished by %s, asks nothing", async (_by, finish) => {
  expect(await finish({ ...YU, email: "yu@example.com" })).toEqual(ACCOUNT);
  expect(fetch).not.toHaveBeenCalled();
});

it("a cancelled setup ends the question", async () => {
  let signal: AbortSignal | undefined;
  fetch.mockImplementation((_url: URL, init: RequestInit) => {
    signal = init.signal!;
    return new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    });
  });
  const running = Effect.runFork(setup(YU));
  await rs.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await Effect.runPromise(Fiber.interrupt(running));
  expect(signal!.aborted).toBe(true);
});
