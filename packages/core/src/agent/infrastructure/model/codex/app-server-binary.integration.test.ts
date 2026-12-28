import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { noRomeTools } from "../../../../test/tool-calls.js";
import type { ModelSession, ModelSessionEvent } from "../../../domain/model-port.js";
import {
  CodexAppServerProvider,
  codexToolOverrides,
  turnToolOverrides,
} from "./app-server-provider.js";
import { AppServerClient } from "./app-server-client.js";
import { CodexAppServerManager } from "./app-server-manager.js";
import { Method } from "./app-server-protocol.js";
import { codexAppServerConfigArgs } from "./rome-credits-provider.js";

interface MockModel {
  home: string;
  /** Every request body the mock model received, in order. */
  requests: unknown[];
  close: () => Promise<void>;
}

/** What the mock model outputs for one request: by default, a message "ok". `hang` never answers. */
type MockReply = (body: unknown, index: number) => Record<string, unknown> | "hang" | null;

const OK_MESSAGE = {
  type: "message",
  role: "assistant",
  id: "msg-1",
  content: [{ type: "output_text", text: "ok" }],
};

/** A Codex home whose default provider is a mock Responses model that answers "ok". */
async function startMockModel(reply?: MockReply): Promise<MockModel> {
  const home = await mkdtemp(join(tmpdir(), "rome-codex-app-server-"));
  const requests: unknown[] = [];
  const modelServer = createServer((request, response) => {
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const item = reply?.(body, requests.length - 1) ?? OK_MESSAGE;
      if (item === "hang") return;
      const events = [
        { type: "response.created", response: { id: "resp-1" } },
        { type: "response.output_item.done", item },
        {
          type: "response.completed",
          response: {
            id: "resp-1",
            usage: {
              input_tokens: 0,
              input_tokens_details: null,
              output_tokens: 0,
              output_tokens_details: null,
              total_tokens: 0,
            },
          },
        },
      ];
      const stream = events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      response.writeHead(200, { "content-type": "text/event-stream" }).end(stream);
    });
  });
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
  const address = modelServer.address();
  if (!address || typeof address === "string") throw new Error("mock model server did not bind");
  await writeFile(
    join(home, "config.toml"),
    [
      'model = "gpt-6-astra"',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      'model_provider = "rome_test"',
      "",
      "[model_providers.rome_test]",
      'name = "Rome test provider"',
      `base_url = "http://127.0.0.1:${address.port}/v1"`,
      'wire_api = "responses"',
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "",
    ].join("\n"),
  );
  return {
    home,
    requests,
    close: async () => {
      modelServer.closeAllConnections();
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    },
  };
}

/**
 * Smoke the bundled Codex binary, not a mocked JSON-RPC peer. This pins the
 * paginated-history contract that Rome's borrowed exact forks depend on.
 */
describe("bundled Codex app-server", () => {
  it("lists GPT-6.2 and GPT-6.3 models from the bundled catalog", async () => {
    const { home, close } = await startMockModel();
    const client = new AppServerClient({
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH ?? "" },
      onNotification: () => {},
      onServerRequest: () => ({}),
    });

    try {
      client.start();
      await client.request(Method.initialize, {
        clientInfo: { name: "rome-test", title: "Rome test", version: "0" },
        capabilities: { experimentalApi: true },
      });
      client.notify(Method.initialized, {});
      const listed = (await client.request("model/list", {
        includeHidden: false,
      })) as { data: Array<{ model: string; hidden: boolean }> };
      expect(listed.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ model: "gpt-6.2-sol", hidden: false }),
          expect.objectContaining({ model: "gpt-6.2-astra", hidden: false }),
          expect.objectContaining({ model: "gpt-6.3-astra", hidden: false }),
        ]),
      );
    } finally {
      client.close();
      await close();
    }
  }, 30_000);

  it("starts an Astra thread and reverts its borrowed turn", async () => {
    const { home, close } = await startMockModel();

    let resolveTurnCompleted!: (params: {
      threadId: string;
      turn: { id: string; status: string };
    }) => void;
    const turnCompleted = new Promise<{
      threadId: string;
      turn: { id: string; status: string };
    }>((resolve) => {
      resolveTurnCompleted = resolve;
    });
    const client = new AppServerClient({
      cwd: home,
      env: {
        HOME: home,
        CODEX_HOME: home,
        PATH: process.env.PATH ?? "",
      },
      onNotification: (method, params) => {
        if (method === "turn/completed") {
          resolveTurnCompleted(
            params as { threadId: string; turn: { id: string; status: string } },
          );
        }
      },
      onServerRequest: () => ({}),
    });

    try {
      client.start();
      await client.request(Method.initialize, {
        clientInfo: { name: "rome-test", title: "Rome test", version: "0" },
        capabilities: { experimentalApi: true },
      });
      client.notify(Method.initialized, {});

      const started = (await client.request(Method.threadStart, {
        model: "gpt-6-astra",
        cwd: home,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        baseInstructions: "Integration-test thread; do not modify files.",
        config: {
          model_reasoning_summary: "detailed",
          hide_agent_reasoning: false,
        },
        historyMode: "paginated",
        dynamicTools: null,
      })) as {
        thread: { id: string; model: string; historyMode: string; turns: unknown[] };
      };
      expect(started.thread).toMatchObject({
        model: "gpt-6-astra",
        historyMode: "paginated",
      });

      const turnStarted = (await client.request(Method.turnStart, {
        threadId: started.thread.id,
        input: [{ type: "text", text: "Reply with ok.", text_elements: [] }],
        model: "gpt-6-astra",
        effort: "low",
        approvalPolicy: "never",
      })) as { turn: { id: string } };
      await expect(turnCompleted).resolves.toMatchObject({
        threadId: started.thread.id,
        turn: { id: turnStarted.turn.id, status: "completed" },
      });

      const beforeRevert = (await client.request(Method.threadTurnsList, {
        threadId: started.thread.id,
      })) as { data: Array<{ id: string }> };
      expect(beforeRevert.data.map((turn) => turn.id)).toEqual([turnStarted.turn.id]);

      const reverted = (await client.request(Method.threadRevert, {
        threadId: started.thread.id,
        beforeTurnId: turnStarted.turn.id,
      })) as { thread: { id: string; historyMode: string } };
      expect(reverted.thread).toMatchObject({
        id: started.thread.id,
        historyMode: "paginated",
      });
      const afterRevert = (await client.request(Method.threadTurnsList, {
        threadId: started.thread.id,
      })) as { data: unknown[] };
      expect(afterRevert.data).toEqual([]);
    } finally {
      client.close();
      await close();
    }
  }, 30_000);

  it("shows agents no bundled Codex skill except imagegen with the image tool", async () => {
    const { home, requests, close } = await startMockModel();
    const completions = new Map<string, () => void>();
    const client = new AppServerClient({
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH ?? "" },
      configArgs: codexAppServerConfigArgs(null),
      onNotification: (method, params) => {
        if (method === "turn/completed")
          completions.get((params as { threadId: string }).threadId)?.();
      },
      onServerRequest: () => ({}),
    });
    // Skill names in the <skills_instructions> message Codex sends the model.
    const advertisedSkills = (body: unknown) => {
      const text = JSON.stringify(body);
      const block = /<skills_instructions>.*?<\/skills_instructions>/.exec(text)?.[0] ?? "";
      return [...block.matchAll(/\\n- ([\w-]+): /g)].map((match) => match[1]);
    };

    try {
      client.start();
      await client.request(Method.initialize, {
        clientInfo: { name: "rome-test", title: "Rome test", version: "0" },
        capabilities: { experimentalApi: true },
      });
      client.notify(Method.initialized, {});

      const listed = (await client.request("skills/list", { cwds: [home] })) as {
        data: Array<{ skills: Array<{ name: string; enabled: boolean }> }>;
      };
      expect(listed.data.flatMap((entry) => entry.skills.filter((skill) => skill.enabled))).toEqual(
        [],
      );

      for (const [builtinTools, expected] of [
        [[], []],
        [["ImageGeneration"], ["imagegen"]],
      ] as const) {
        const { sandbox, config } = codexToolOverrides(builtinTools);
        const started = (await client.request(Method.threadStart, {
          model: "gpt-6-astra",
          cwd: home,
          approvalPolicy: "never",
          sandbox,
          baseInstructions: "Integration-test thread; do not modify files.",
          config,
          historyMode: "paginated",
          dynamicTools: null,
        })) as { thread: { id: string } };
        const completed = new Promise<void>((resolve) =>
          completions.set(started.thread.id, resolve),
        );
        await client.request(Method.turnStart, {
          threadId: started.thread.id,
          input: [{ type: "text", text: "Reply with ok.", text_elements: [] }],
          model: "gpt-6-astra",
          effort: "low",
          approvalPolicy: "never",
        });
        await completed;
        expect(advertisedSkills(requests.at(-1))).toEqual(expected);
      }
    } finally {
      client.close();
      await close();
    }
  }, 30_000);
  it("asks before any command of a turn with limited tools, and runs none Rome declines", async () => {
    // docs/design/access.md: a limited Codex turn reads no file only because
    // `untrusted` asks before every command, even one Codex deems safe.
    const marker = join(tmpdir(), `rome-limited-${process.pid}-${Date.now()}`);
    // Codex offers its shell to the model inside its `exec` code tool.
    const { home, close } = await startMockModel((_body, index) =>
      index > 0
        ? null
        : {
            type: "custom_tool_call",
            id: "ctc-1",
            call_id: "call-1",
            name: "exec",
            // `pwd` is a command Codex itself deems safe: it asks for it too.
            input: `for (const cmd of ["pwd", "touch ${marker}"]) { try { await tools.exec_command({ cmd }); } catch {} }`,
          },
    );
    const asked: string[] = [];
    let resolveCompleted!: () => void;
    const completed = new Promise<void>((resolve) => {
      resolveCompleted = resolve;
    });
    const client = new AppServerClient({
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH ?? "" },
      onNotification: (method) => {
        if (method === "turn/completed") resolveCompleted();
      },
      // As Rome's app-server manager answers every ask.
      onServerRequest: (method) => {
        asked.push(method);
        return method.endsWith("requestApproval") ? { decision: "decline" } : { permissions: {} };
      },
    });

    try {
      client.start();
      await client.request(Method.initialize, {
        clientInfo: { name: "rome-test", title: "Rome test", version: "0" },
        capabilities: { experimentalApi: true },
      });
      client.notify(Method.initialized, {});
      const { sandbox, config } = codexToolOverrides(["Bash", "Read"]);
      const started = (await client.request(Method.threadStart, {
        model: "gpt-6.3-astra",
        cwd: home,
        approvalPolicy: "never",
        sandbox,
        baseInstructions: "Integration-test thread; do not modify files.",
        config,
        historyMode: "paginated",
        dynamicTools: null,
      })) as { thread: { id: string } };
      await client.request(Method.turnStart, {
        threadId: started.thread.id,
        input: [{ type: "text", text: "Run pwd.", text_elements: [] }],
        model: "gpt-6.3-astra",
        effort: "low",
        ...turnToolOverrides(true, ["Bash", "Read"]),
      });
      await completed;
      expect(
        asked.filter((method) => method === "item/commandExecution/requestApproval"),
      ).toHaveLength(2);
      await expect(access(marker)).rejects.toThrow();
    } finally {
      client.close();
      await close();
      await rm(marker, { force: true });
    }
  }, 30_000);

  it("compacts a resumed thread between turns, and stops a compaction for a turn", async () => {
    const say = (text: string) => ({ ...OK_MESSAGE, content: [{ type: "output_text", text }] });
    let hangs = false;
    const { home, requests, close } = await startMockModel((_body, index) => {
      if (hangs) return "hang";
      return index === 0 ? say("the long first answer") : index === 1 ? say("the summary") : null;
    });
    const provider = new CodexAppServerProvider({
      warmup: false,
      appServerManager: new CodexAppServerManager({
        env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH ?? "" },
      }),
    });
    const open = async (modelThreadId?: string) => {
      const session = await provider.openSession({
        config: {
          model: "gpt-6-astra",
          systemPrompt: "Integration-test thread.",
          builtinTools: [],
          reasoningEffort: "low",
          workingDir: home,
          env: {},
        },
        tools: noRomeTools(),
        thread: modelThreadId ? { kind: "resume", modelThreadId } : { kind: "new" },
      });
      return { session, events: session.events[Symbol.asyncIterator]() };
    };
    const untilTerminal = async (events: AsyncIterator<ModelSessionEvent>) => {
      const types: string[] = [];
      for (;;) {
        const { value, done } = await events.next();
        if (done) return types;
        types.push(value.type);
        if (value.type === "result" || value.type === "error") return types;
      }
    };

    const sessions: ModelSession[] = [];
    try {
      const first = await open();
      sessions.push(first.session);
      await first.session.sendUserInput({ text: "The first question" });
      expect((await untilTerminal(first.events)).at(-1)).toBe("result");
      const threadId = first.session.modelThreadId;
      await first.session.close();

      const idle = await open(threadId);
      sessions.push(idle.session);
      await idle.session.compact!();
      const compacted = await untilTerminal(idle.events);
      expect(compacted).toContain("model_context_compacted");
      expect(compacted.at(-1)).toBe("result");
      expect(idle.session.modelThreadId).toBe(threadId);

      await idle.session.sendUserInput({ text: "The second question" });
      expect((await untilTerminal(idle.events)).at(-1)).toBe("result");
      const afterwards = JSON.stringify(requests.at(-1));
      expect(afterwards).toContain("the summary");
      expect(afterwards).not.toContain("the long first answer");

      const sent = requests.length;
      hangs = true;
      await idle.session.compact!();
      await expect.poll(() => requests.length, { timeout: 5_000 }).toBeGreaterThan(sent);
      hangs = false;
      await idle.session.interrupt("a turn came");
      const stopped = await untilTerminal(idle.events);
      expect(stopped).not.toContain("model_context_compacted");
      expect(stopped.at(-1)).toBe("result");
      await idle.session.sendUserInput({ text: "The third question" });
      expect((await untilTerminal(idle.events)).at(-1)).toBe("result");
      expect(JSON.stringify(requests.at(-1))).toContain("The second question");
    } finally {
      for (const session of sessions) await session.close();
      provider.close();
      await close();
    }
  }, 60_000);
});
