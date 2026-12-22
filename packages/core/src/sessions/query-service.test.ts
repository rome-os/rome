import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eq } from "drizzle-orm";
import { buildAgent, createTestDb, type TestDb } from "../test/helpers.js";
import type { Agent } from "../agent/index.js";
import { channels, romeAgentMessages, romeSessions } from "../db/schema.js";
import { SessionQueryRepository } from "../db/repositories/session-query.js";
import { WebChatRepository } from "../webchat/repository.js";
import { SessionQueryService } from "./query-service.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import { speakerFixture } from "../test/speakers.js";

describe("SessionQueryService", () => {
  let testDb: TestDb;
  let webchat: WebChatRepository;
  let service: SessionQueryService;
  // The agent of each channel's account, as the hook's `accountAgentOf` answers it.
  const links: Record<string, string | null> = {
    telegram: "code-review:skill_review",
    feishu: "core:main",
    discord: null,
  };

  beforeEach(() => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    testDb = createTestDb();
    // Each channel records its account, `<channel>-bot` on a platform of its name.
    for (const channel of [...Object.keys(links), "email"]) {
      testDb.db
        .insert(channels)
        .values({
          id: channel,
          connectionKind: channel,
          platform: channel,
          platformAccountId: `${channel}-bot`,
          createdAt: new Date(0),
        })
        .run();
    }
    webchat = new ChatsWebChatRepository(testDb.db);
    const appAgent = (name: string): Agent => ({
      ...buildAgent(name),
      ownerType: "app",
      ownerId: "code-review",
    });
    const codeReviewAgent = appAgent("code-review:code-review-agent");
    const skillReviewAgent = appAgent("code-review:skill_review");
    const currentRecords = new Map([
      ["code-review:code-review-agent", codeReviewAgent],
      ["code-review:skill_review", skillReviewAgent],
    ]);
    const resolvableRecords = new Map([
      ...currentRecords,
      ["code-review-agent", codeReviewAgent] as const,
    ]);
    service = new SessionQueryService({
      repository: new SessionQueryRepository(testDb.db),
      agentLoader: { find: (name) => resolvableRecords.get(name) },
      agentsByName: () => new Map(resolvableRecords),
      appCatalog: {
        listResolved: () => [
          {
            appId: "code-review",
            displayName: "Code Review",
            iconAbsolutePath: "/tmp/code-review.png",
          },
        ],
      },
      accountAgentOf: (channel) => (channel in links ? links[channel] : undefined),
      channelNames: () => Object.keys(links),
      now: () => new Date("2026-07-15T12:00:00.000Z"),
    });
  });

  afterEach(() => {
    rs.useRealTimers();
    testDb.close();
  });

  /** Rome's speaker on `channel` in the chat at `address`, as the channel's first message placed it. */
  function channelSpeaker(input: {
    channel: string;
    address: string;
    kind: "private" | "group";
    agentName: string;
  }): { id: string } {
    const fixture = speakerFixture(testDb.db);
    const chat = fixture.chat(
      input.channel,
      input.address,
      input.kind === "private" ? "dm" : "group",
      input.address,
    );
    const id = fixture.speaker({
      id: `${input.channel}:${input.address}`,
      chat,
      accountId: `${input.channel}-bot`,
      agentName: input.agentName,
    });
    return { id };
  }

  async function seedRun(input: {
    messageId: string;
    sessionId: string;
    turnId: string;
    createdAt: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    status: "completed" | "interrupted" | "error";
  }) {
    await webchat.appendTraceBlocks({
      messageId: input.messageId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      startSeq: 0,
      blocks: [
        {
          type: input.status === "error" ? "error" : "result",
          content: input.status === "error" ? "failed" : "done",
          accounting: {
            provider: input.provider,
            model: input.model,
            usage: {
              inputTokens: input.inputTokens,
              outputTokens: input.outputTokens,
              cacheReadTokens: input.cacheReadTokens ?? 0,
              cacheWriteTokens: input.cacheWriteTokens ?? 0,
            },
            costUsd: input.costUsd,
          },
        },
        {
          type: "turn_end",
          turnId: input.turnId,
          status: input.status,
          durationMs: 1_000,
        },
      ],
    });
    await testDb.db
      .update(romeAgentMessages)
      .set({ createdAt: new Date(input.createdAt) })
      .where(eq(romeAgentMessages.id, input.messageId));
  }

  // A chat reads the same whether it is stored as a webchat row or as a
  // webchat channel row, so moving the stored type changes nothing here.
  it.each([
    ["a webchat row", "webchat"],
    ["a webchat channel row", "channel"],
  ])("lists and groups a chat stored as %s as a chat", async (_label, storedType) => {
    await webchat.createSession("chat-1", "Chat");
    await testDb.db
      .update(romeSessions)
      .set({ type: storedType })
      .where(eq(romeSessions.id, "chat-1"));
    await seedRun({
      messageId: "chat-run",
      sessionId: "chat-1",
      turnId: "chat-turn",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 1,
      outputTokens: 1,
      status: "completed",
    });

    const page = await service.querySessions({
      scope: { time: { kind: "all" }, timeZone: "UTC", sessions: { types: ["webchat"] } },
      page: { offset: 0, limit: 10 },
    });
    const metrics = await service.queryMetrics({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      projections: [{ id: "types", groupBy: "type", interval: "none", rankBy: "runs", limit: 10 }],
    });

    expect(page.sessions).toEqual([
      expect.objectContaining({ id: "chat-1", type: "webchat", displayTitle: "Chat" }),
    ]);
    expect(metrics.projections[0]?.groups).toEqual([
      expect.objectContaining({ key: "type:webchat", runCount: 1 }),
    ]);
  });

  it("derives model, outcome, and app projections from canonical trace data", async () => {
    await webchat.ensureRomeSession({
      id: "review-session",
      type: "action",
      name: "code-review-agent:opaque-id",
      agentName: "code-review-agent",
      projectName: "Rome",
      projectPath: "/workspace/rome",
      trigger: { triggerName: "code_review_pr_review" },
    });
    await seedRun({
      messageId: "run-gpt",
      sessionId: "review-session",
      turnId: "turn-gpt",
      createdAt: "2026-07-14T09:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 11,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 3,
      costUsd: 0.12,
      status: "completed",
    });
    await seedRun({
      messageId: "run-claude",
      sessionId: "review-session",
      turnId: "turn-claude",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      inputTokens: 20,
      outputTokens: 10,
      cacheReadTokens: 4,
      cacheWriteTokens: 1,
      costUsd: 0.3,
      status: "error",
    });

    const result = await service.queryMetrics({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      projections: [
        {
          id: "trend",
          groupBy: "model",
          interval: "day",
          rankBy: "tokens",
          limit: 6,
          includeOther: true,
        },
        {
          id: "breakdown",
          groupBy: "app",
          interval: "none",
          rankBy: "runs",
          limit: 50,
        },
        {
          id: "agents",
          groupBy: "agent",
          interval: "none",
          rankBy: "runs",
          limit: 50,
        },
      ],
    });

    expect(result.totals).toEqual({
      sessionCount: 1,
      runCount: 2,
      usage: {
        inputTokens: 31,
        outputTokens: 15,
        cacheReadTokens: 6,
        cacheWriteTokens: 4,
        totalTokens: 56,
        costUsd: 0.42,
        costedRunCount: 2,
      },
      outcomes: { completed: 1, interrupted: 0, error: 1, unknown: 0 },
    });
    expect(result.projections[0]?.groups).toEqual([
      expect.objectContaining({
        key: "model:anthropic:claude-sonnet-4.5",
        runCount: 1,
        usage: expect.objectContaining({ totalTokens: 35 }),
      }),
      expect.objectContaining({
        key: "model:openai:gpt-5.4",
        runCount: 1,
        usage: expect.objectContaining({ totalTokens: 21 }),
      }),
    ]);
    expect(result.projections[0]?.buckets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ bucket: "2026-07-14", runCount: 1 }),
        expect.objectContaining({ bucket: "2026-07-15", runCount: 1 }),
      ]),
    );
    expect(result.projections[1]?.groups).toEqual([
      expect.objectContaining({
        key: "app:code-review",
        label: "Code Review",
        sessionCount: 1,
        runCount: 2,
        iconUrl: "/api/apps/code-review/icon",
      }),
    ]);
    expect(result.projections[2]?.groups).toEqual([
      expect.objectContaining({
        key: "agent:code-review-agent",
        label: "Code Review Agent",
        description: "Code Review",
        iconUrl: "/api/apps/code-review/icon",
      }),
    ]);
  });

  // Building a formatter costs far more than formatting a date with one.
  it("builds as many date formatters for many runs as for one", async () => {
    const formattersFor = async (runCount: number) => {
      for (let index = 0; index < runCount; index++) {
        testDb.db
          .insert(romeAgentMessages)
          .values({
            id: `run-${runCount}-${index}`,
            sessionId: "busy",
            role: "trace",
            content: "[]",
            turnId: `turn-${runCount}-${index}`,
            createdAt: new Date(Date.now() - (index + 1) * 36e5),
          })
          .run();
      }
      let built = 0;
      // A proxy, since a spy's instances are not real formatters.
      const original = Intl.DateTimeFormat;
      Intl.DateTimeFormat = new Proxy(original, {
        construct(target, args) {
          built++;
          return Reflect.construct(target, args);
        },
      });
      try {
        const metrics = await service.queryMetrics({
          scope: { time: { kind: "preset", value: "7d" }, timeZone: "America/Los_Angeles" },
          projections: [{ id: "trend", groupBy: "app", interval: "day", rankBy: "runs" }],
        });
        return { built, runs: metrics.totals.runCount };
      } finally {
        Intl.DateTimeFormat = original;
      }
    };
    testDb.db
      .insert(romeSessions)
      .values({
        id: "busy",
        name: "Busy",
        type: "subagent",
        createdAt: new Date(0),
        activityAt: new Date(0),
      })
      .run();

    const one = await formattersFor(1);
    const many = await formattersFor(20);

    expect([one.runs, many.runs]).toEqual([1, 21]);
    expect(many.built).toBe(one.built);
  });

  it("builds display titles from the local part of canonical agent ids", async () => {
    await webchat.ensureRomeSession({
      id: "canonical-agent-session",
      type: "subagent",
      name: "",
      agentName: "code-review:skill_review",
    });
    await seedRun({
      messageId: "canonical-agent-run",
      sessionId: "canonical-agent-session",
      turnId: "canonical-agent-turn",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 1,
      outputTokens: 1,
      status: "completed",
    });

    const result = await service.querySessions({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      page: { offset: 0, limit: 10 },
    });

    expect(result.sessions).toEqual([
      expect.objectContaining({
        id: "canonical-agent-session",
        agentName: "code-review:skill_review",
        displayTitle: "Skill Review",
        owner: expect.objectContaining({ label: "Code Review" }),
      }),
    ]);
  });

  it("attributes legacy session agent names through current canonical records", async () => {
    await webchat.ensureRomeSession({
      id: "legacy-agent-session",
      type: "action",
      name: "legacy agent",
      agentName: "code-review-agent",
    });
    await seedRun({
      messageId: "legacy-agent-run",
      sessionId: "legacy-agent-session",
      turnId: "legacy-agent-turn",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 4,
      outputTokens: 2,
      costUsd: 0.25,
      status: "completed",
    });
    await webchat.ensureRomeSession({
      id: "removed-agent-session",
      type: "action",
      name: "removed agent",
      agentName: "removed-agent",
    });
    await seedRun({
      messageId: "removed-agent-run",
      sessionId: "removed-agent-session",
      turnId: "removed-agent-turn",
      createdAt: "2026-07-15T09:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 3,
      outputTokens: 1,
      costUsd: 0.1,
      status: "completed",
    });

    const installed = await service.querySessions({
      scope: {
        time: { kind: "all" },
        timeZone: "UTC",
        sessions: { owners: [{ kind: "app", appId: "code-review" }] },
      },
      search: "Code Review",
      page: { offset: 0, limit: 10 },
    });
    const uninstalled = await service.querySessions({
      scope: {
        time: { kind: "all" },
        timeZone: "UTC",
        sessions: { owners: [{ kind: "uninstalled" }] },
      },
      page: { offset: 0, limit: 10 },
    });
    const metrics = await service.queryMetrics({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      projections: [{ id: "apps", groupBy: "app", interval: "none", rankBy: "cost" }],
    });

    expect(installed.sessions).toEqual([
      expect.objectContaining({
        id: "legacy-agent-session",
        agentName: "code-review-agent",
        owner: expect.objectContaining({ type: "app", id: "code-review", label: "Code Review" }),
      }),
    ]);
    expect(uninstalled.sessions).toEqual([
      expect.objectContaining({
        id: "removed-agent-session",
        owner: expect.objectContaining({ type: "unknown", label: "Uninstalled App" }),
      }),
    ]);
    expect(metrics.projections[0]?.groups).toEqual([
      expect.objectContaining({
        key: "app:code-review",
        usage: expect.objectContaining({ costUsd: 0.25 }),
      }),
      expect.objectContaining({
        key: "app:uninstalled",
        usage: expect.objectContaining({ costUsd: 0.1 }),
      }),
    ]);
  });

  it("applies run filters before computing session rows and their stats", async () => {
    await webchat.ensureRomeSession({
      id: "mixed-model-session",
      type: "action",
      name: "mixed",
      agentName: "code-review-agent",
    });
    await webchat.ensureRomeSession({
      id: "claude-only-session",
      type: "action",
      name: "claude only",
      agentName: "code-review-agent",
    });
    await seedRun({
      messageId: "mixed-gpt",
      sessionId: "mixed-model-session",
      turnId: "mixed-gpt-turn",
      createdAt: "2026-07-15T08:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 10,
      outputTokens: 5,
      status: "completed",
    });
    await seedRun({
      messageId: "mixed-claude",
      sessionId: "mixed-model-session",
      turnId: "mixed-claude-turn",
      createdAt: "2026-07-15T09:00:00.000Z",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      inputTokens: 100,
      outputTokens: 50,
      status: "error",
    });
    await seedRun({
      messageId: "claude-only",
      sessionId: "claude-only-session",
      turnId: "claude-only-turn",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "anthropic",
      model: "claude-sonnet-4.5",
      inputTokens: 20,
      outputTokens: 10,
      status: "completed",
    });

    const result = await service.querySessions({
      scope: {
        time: { kind: "all" },
        timeZone: "UTC",
        runs: { models: [{ kind: "named", provider: "openai", name: "gpt-5.4" }] },
      },
      sort: { field: "tokens", direction: "desc" },
      page: { offset: 0, limit: 10 },
    });

    expect(result.total).toBe(1);
    expect(result.sessions).toEqual([
      expect.objectContaining({
        id: "mixed-model-session",
        stats: expect.objectContaining({
          runCount: 1,
          usage: expect.objectContaining({ totalTokens: 15 }),
          outcomes: { completed: 1, interrupted: 0, error: 0, unknown: 0 },
        }),
      }),
    ]);
  });

  it("does not label an unattributed project as the long-tail Other group", async () => {
    await webchat.ensureRomeSession({
      id: "unattributed-session",
      type: "action",
      name: "unattributed",
      agentName: "code-review-agent",
      projectPath: null,
    });
    await seedRun({
      messageId: "unattributed-run",
      sessionId: "unattributed-session",
      turnId: "unattributed-turn",
      createdAt: "2026-07-15T08:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 10,
      outputTokens: 5,
      status: "completed",
    });

    const result = await service.queryMetrics({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      projections: [
        {
          id: "projects",
          groupBy: "project",
          interval: "none",
          rankBy: "runs",
        },
      ],
    });

    expect(result.projections[0]?.groups).toEqual([
      expect.objectContaining({
        key: "project:none",
        label: "No project",
        description: null,
        kind: "unknown",
        dimension: { dimension: "project", path: null, label: "No project" },
      }),
    ]);
  });

  it.each([
    [
      "a group keeps its own agent choice",
      "telegram",
      "group",
      "code-review-agent",
      false,
      "code-review-agent",
    ],
    [
      "a private chat follows the link",
      "telegram",
      "private",
      "code-review-agent",
      false,
      "code-review:skill_review",
    ],
    [
      "a group with no choice follows the link",
      "telegram",
      "group",
      "main",
      false,
      "code-review:skill_review",
    ],
    ["a group pinned to main stays main", "telegram", "group", "main", true, null],
    [
      "a group pinned to main with its own choice stays main",
      "telegram",
      "group",
      "code-review-agent",
      true,
      null,
    ],
    ["a channel linked to main reads as main", "feishu", "group", "main", false, null],
    [
      "a silent channel keeps the stored agent",
      "discord",
      "group",
      "code-review-agent",
      false,
      "code-review-agent",
    ],
    [
      "a service with no link keeps the stored agent",
      "email",
      "private",
      "code-review-agent",
      false,
      "code-review-agent",
    ],
  ] as const)("labels a channel conversation by the agent that answers it: %s", async (_label, channel, threadType, stored, pinnedMain, expected) => {
    const { id } = channelSpeaker({
      channel,
      address: "thread-1",
      kind: threadType,
      agentName: stored,
    });
    if (pinnedMain) {
      await testDb.db
        .update(romeSessions)
        .set({
          channelSettings: {
            schemaVersion: 1,
            overrides: { routing: { agentName: null } },
            updatedAt: "2026-07-15T10:00:00.000Z",
            updatedBy: { kind: "guardian" },
          },
        })
        .where(eq(romeSessions.id, id));
    }

    await seedRun({
      messageId: "channel-run",
      sessionId: id,
      turnId: "channel-turn",
      createdAt: "2026-07-15T10:00:00.000Z",
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 1,
      outputTokens: 1,
      status: "completed",
    });
    const filtered = async (agentName: string) =>
      (
        await service.querySessions({
          scope: { time: { kind: "all" }, timeZone: "UTC", sessions: { agentNames: [agentName] } },
          page: { offset: 0, limit: 10 },
        })
      ).sessions.map((session) => session.id);
    const metrics = await service.queryMetrics({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      projections: [{ id: "agents", groupBy: "agent", interval: "none", rankBy: "runs" }],
    });

    const detail = await service.getSession(id);

    expect(detail?.agentName).toBe(expected);
    expect(detail?.owner.label).toBe(expected?.startsWith("code-review") ? "Code Review" : "Rome");
    expect(await filtered(expected ?? "main")).toEqual([id]);
    for (const other of ["main", "code-review-agent", "code-review:skill_review"]) {
      if (other !== (expected ?? "main")) expect(await filtered(other)).toEqual([]);
    }
    expect(metrics.projections[0]?.groups.map((group) => group.key)).toEqual([
      `agent:${expected ?? "main"}`,
    ]);
  });

  it("finds a channel conversation by the name of the agent that answers it", async () => {
    const follows = channelSpeaker({
      channel: "telegram",
      address: "thread-1",
      kind: "group",
      agentName: "main",
    });
    const keeps = channelSpeaker({
      channel: "telegram",
      address: "thread-2",
      kind: "group",
      agentName: "code-review-agent",
    });
    for (const [index, sessionId] of [follows.id, keeps.id].entries()) {
      await seedRun({
        messageId: `channel-run-${index}`,
        sessionId,
        turnId: `channel-turn-${index}`,
        createdAt: "2026-07-15T10:00:00.000Z",
        provider: "openai",
        model: "gpt-5.4",
        inputTokens: 1,
        outputTokens: 1,
        status: "completed",
      });
    }

    const page = await service.querySessions({
      scope: { time: { kind: "all" }, timeZone: "UTC" },
      search: "skill_review",
      page: { offset: 0, limit: 10 },
    });

    expect(page.sessions.map((session) => session.id)).toEqual([follows.id]);
  });
});
