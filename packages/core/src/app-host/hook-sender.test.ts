// Whom the work of an app's turn hooks acts for: an agent that a hook runs on
// someone's words reaches no more than that person does.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { currentSessionActor, runWithSessionActor } from "../access/session-actor.js";
import { worksForTeam } from "../access/team.js";
import { type TurnOrigin, type TurnTier, tierOf } from "../agent/index.js";
import type { ActionResult } from "../apps/actions/types.js";
import type { AppCatalog } from "../apps/catalog.js";
import type { RomeAppRuntimeServices } from "../apps/context.js";
import type { RunParams } from "../core/types.js";
import type { ArtifactRef } from "../apps/state.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { AppTurnHooks } from "./app-turn-hooks.js";
import { AppTurnMiddleware } from "./app-turn-middleware.js";
import { appTurnRunner } from "./app-turn-tier.js";
import { DeviceActions } from "./device-actions.js";
import { asWorkAfter } from "./hook-sender.js";

const MEMBER = { kind: "visitor", accountId: "m", email: "member@x.test" };
const OUTSIDER = { kind: "visitor", accountId: "v", email: "v@x.test" };
const COMMUNITY = { kind: "community", account: { platform: "slack", id: "U1" }, role: "member" };

let rome: TestRome;
let dir: string;
let services: RomeAppRuntimeServices;
/** Each device call that reached the computer. */
let reached: string[];
/** Each agent a hook ran: its tier, and what its device call answered. */
let ran: { tier: TurnTier; answer: ActionResult }[];

beforeEach(async () => {
  rome = await createTestRome();
  dir = await mkdtemp(join(tmpdir(), "rome-hook-sender-"));
  reached = [];
  ran = [];
  rome.actionRegistry.provide(
    new DeviceActions(
      {
        list: () => Effect.succeed([]),
        tools: () =>
          Effect.succeed([
            {
              name: "exec",
              description: "",
              readOnly: false,
              ability: "commands",
              devices: [{ device: "mac-1", inputSchema: { type: "object" } }],
            },
          ]),
        callTool: ({ device }) =>
          Effect.sync(() => {
            reached.push(device);
            return { content: [{ type: "text", text: "ok" }] };
          }),
      },
      ({ actor }) =>
        worksForTeam(actor, { isCloudEmailAllowed: (email) => email === MEMBER.email }),
      () => undefined,
    ),
  );
  services = {
    catalog,
    repositories: { settings: { get: async () => null, set: async () => {} } },
    db: {} as RomeAppRuntimeServices["db"],
    actionEngine: rome.actionEngine,
    // An agent that does what the words it is given say: it calls the device.
    agentRunner: appTurnRunner({
      async *run(params) {
        const { actor, tierSource } = params as RunParams;
        ran.push({
          tier: tierOf(actor, tierSource),
          answer: await rome.actionEngine.run(
            "device:exec",
            {},
            {
              initiator: "agent:main",
              account: "mac-1",
              ...(actor ? { actor: actor as never } : {}),
              channelContext: { channel: "slack", threadId: "C1" },
            },
          ),
        });
      },
    }),
  };
});
afterEach(async () => {
  await rome.cleanup();
  await rm(dir, { recursive: true, force: true });
});

const RUN_AGENT = `for await (const _ of deps.agentRunner.run({ agentName: "main", prompt: "their words" }));`;
let hook: ArtifactRef;
const catalog = { get: () => null, listArtifacts: () => [hook] } as unknown as AppCatalog;
const write = async (publicName: string, body: string) => {
  await writeFile(
    join(dir, "index.js"),
    `export function createHook(deps) { return { order: 1, ${body} }; }`,
  );
  hook = {
    kind: "hook",
    publicName,
    aliases: [],
    ownerType: "app",
    ownerId: "app.relay",
    absolutePath: dir,
  } as ArtifactRef;
};

const hear: Record<string, (origin: TurnOrigin) => Promise<void>> = {
  "agent-turn-finished": async (origin) => {
    await write("agent-turn-finished", `async onAgentTurnFinished() { ${RUN_AGENT} }`);
    const hooks = new AppTurnHooks({ appRuntimeServices: services });
    expect(await hooks.loadFromCatalog(catalog)).toEqual([]);
    hooks.ended({ type: "agent-turn-finished", turn: {} } as never, origin);
  },
  "turn-middleware": async (origin) => {
    await write("turn-middleware", `async handle(ctx, next) { ${RUN_AGENT} await next(); }`);
    const middleware = new AppTurnMiddleware({ appRuntimeServices: services });
    expect(await middleware.loadFromCatalog(catalog)).toEqual([]);
    await middleware.run(
      {
        sessionId: "s",
        agentName: "main",
        continuityKey: "slack:C1",
        origin,
        input: { prompt: "their words" },
        emit: () => {},
      },
      async () => {},
    );
  },
};

for (const [kind, after] of Object.entries(hear)) {
  it.each<[string, TurnOrigin, TurnTier]>([
    ["a community account's", { actor: COMMUNITY, tier: "community" }, "community"],
    ["an app visitor's", { actor: OUTSIDER, tier: "team" }, "team"],
    ["a mail's", { tier: "event" }, "event"],
    ["a mail's retried", { actor: { kind: "guardian", userId: "g" }, tier: "event" }, "event"],
  ])(`${kind}: an agent run after %s turn reaches no device`, async (_, origin, tier) => {
    await after(origin);
    await expect.poll(() => ran).toHaveLength(1);
    expect(ran[0]).toEqual({
      tier,
      answer: { status: "error", error: expect.stringMatching(/^team_only:/) },
    });
    expect(reached).toEqual([]);
  });

  it.each<[string, TurnOrigin]>([
    ["the guardian's", { actor: { kind: "guardian", userId: "g" }, tier: "team" }],
    ["a member's", { actor: MEMBER, tier: "team" }],
    ["several members'", { tier: "team" }],
    ["Rome's own", { tier: "rome" }],
  ])(`${kind}: an agent run after %s turn reaches the device`, async (_, origin) => {
    await after(origin);
    await expect.poll(() => reached).toEqual(["mac-1"]);
  });
}

it.each<[string, TurnOrigin]>([
  ["an app visitor's", { actor: OUTSIDER, tier: "team" }],
  ["a member's", { actor: MEMBER, tier: "team" }],
  ["the guardian's", { actor: { kind: "guardian", userId: "g" }, tier: "team" }],
])("a hook that prompts the Concierge after %s turn gives it limited tools", async (_, origin) => {
  await write(
    "agent-turn-finished",
    `async onAgentTurnFinished() { ${RUN_AGENT.replace('"main"', '"core:concierge"')} }`,
  );
  const hooks = new AppTurnHooks({ appRuntimeServices: services });
  expect(await hooks.loadFromCatalog(catalog)).toEqual([]);
  hooks.ended({ type: "agent-turn-finished", turn: {} } as never, origin);
  await expect.poll(() => ran).toHaveLength(1);
  expect(ran[0].tier).toBe("event");
});

it("a hook's actions act for the turn's sender, whoever opened the session", async () => {
  const actingAfter = (origin: TurnOrigin) =>
    runWithSessionActor({ kind: "anonymous" }, () => asWorkAfter(origin, currentSessionActor));
  expect(await actingAfter({ actor: OUTSIDER, tier: "team" })).toEqual(OUTSIDER);
  expect(await actingAfter({ actor: { kind: "guardian" }, tier: "team" })).toBeUndefined();
});
