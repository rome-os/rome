import { expect, it, rs } from "@rstest/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Agent,
  type AgentCatalog,
  createModelResolver,
  createSessions,
  type ModelProvider,
  romeSessionTracing,
  type Session,
  type SessionRepository,
  type TurnActsEvent,
} from "../agent/index.js";
import { bothAvailable, fakeAccounts } from "../test/kit/model-accounts.js";
import { createSessionFromRun } from "./agent-runner.js";

// Who a turn acts for reaches `turnActs`, with the session's tools'
// environment, before the model hears the turn: the commits the turn's first
// tool call makes already name its person.
for (const failing of [false, true]) {
  it(
    failing
      ? "fails a turn whose author cannot be set, before the model hears it"
      : "tells who each turn acts for before the model hears it",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "rome-turn-acts-"));
      const rows = new Map<string, Session>();
      const repository: SessionRepository = {
        session: async (id) => rows.get(id) ?? null,
        current: async () => [...rows.values()][0] ?? null,
        predecessorOf: async () => null,
        add: async (row) => {
          rows.set(row.id, row);
          row.markSaved();
        },
        save: async (row) => {
          row.markSaved();
        },
        replace: async () => {
          throw new Error("unexpected replacement");
        },
        deprecatedCheckpoint: async () => null,
      };
      const agent: Agent = {
        name: "core:main",
        localName: "main",
        ownerId: "core",
        ownerType: "core",
        definition: {
          description: "synthetic",
          tier: "medium",
          providerId: "anthropic",
          reasoningEffort: "high",
          systemPromptPrefix: "Synthetic test",
          tools: [],
          actions: [],
          permissionMode: "default",
        },
      };
      const loader: AgentCatalog = { find: () => agent, list: () => [agent] };
      const order: string[] = [];
      const told: TurnActsEvent[] = [];
      const provider: ModelProvider = {
        id: "anthropic",
        builtinTools: new Set(),
        openSession: async (params) =>
          createSessionFromRun(
            "anthropic",
            async function* () {
              order.push("model");
              yield { type: "result", content: "done" };
            },
            params,
          ),
      };
      const noop = () => {};
      const manager = createSessions(
        {
          agentLoader: loader,
          sessionRepository: repository,
          systemPrompts: { build: () => "Synthetic test", fingerprint: () => "synthetic" } as never,
          modelResolver: createModelResolver({
            providers: [provider],
            accounts: fakeAccounts(bothAvailable()),
          }),
          networkMcpServers: () => ({}),
          skillCatalog: { list: () => [], find: () => undefined },
          turnLifecycle: { started: noop, ended: noop, couldNotStart: noop } as never,
          readAnswerShape: () => {
            throw new Error("unexpected output schema");
          },
          sessionTracing: romeSessionTracing,
          turnUsage: new Proxy({}, { get: () => noop }) as never,
          folders: { defaultWorkingDir: directory, projectsFolder: directory },
          log: { info: noop, warn: noop, error: noop },
          actions: {
            list: () => [],
            permits: () => false,
            appOf: () => undefined,
            find: () => undefined,
            run: async () => ({ status: "ok" }),
          },
          defer: {
            schedule: async () => {
              throw new Error("unexpected defer");
            },
          },
          sessionTools: { forTurn: async () => [] },
          turnActs: async (event) => {
            if (failing) throw new Error("disk full");
            order.push("told");
            told.push(event);
          },
        },
        { keepAliveAcrossTurns: true },
      );
      try {
        const session = await manager.open(
          { agentName: agent.name, channelThreadKey: "webchat:chat-1" },
          {
            workingDir: directory,
            threadContext: { channel: "webchat", threadId: "chat-1", threadType: "private" },
            toolEnv: { ROME_CHANNEL: "webchat", GIT_CONFIG_GLOBAL: "/rome/git/chat-1/config" },
          },
        );
        const member = { kind: "visitor", accountId: "acct-mei" };
        const receipt = session.submit(
          { prompt: "commit it" },
          { actor: member, priority: "next" },
        );
        const turn = await receipt.turn;
        if (failing) {
          const events: Array<{ type: string; error?: unknown }> = [];
          for await (const event of turn.events()) events.push(event as never);
          const error = events.find((event) => event.type === "error");
          expect(String(error?.error)).toContain("whose name this turn's commits carry");
          expect(order).toEqual([]);
          return;
        }
        await rs.waitFor(() => expect(order).toEqual(["told", "model"]));
        expect(told).toEqual([
          {
            toolEnv: { ROME_CHANNEL: "webchat", GIT_CONFIG_GLOBAL: "/rome/git/chat-1/config" },
            actor: member,
            severalPeople: false,
          },
        ]);
      } finally {
        await manager.shutdown();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
