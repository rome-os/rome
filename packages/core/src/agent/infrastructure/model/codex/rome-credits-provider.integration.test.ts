import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import {
  CodexAppServerManager,
  LoginChangedError,
  type CodexThreadBinding,
} from "./app-server-manager.js";
import { Method, type ThreadStartParams } from "./app-server-protocol.js";
import type { CodexLoginChoice } from "../../../domain/model-login.js";
import { ROME_CREDITS_TOKEN_ENV } from "./rome-credits-provider.js";
import { isRomeCreditsExhaustedError } from "./rome-credits-error.js";

const TOKEN = "romeinst_integration_test_token";

async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    try {
      if ((await stat(path)).isDirectory()) found.push(...(await filesContaining(path, needle)));
      else if ((await readFile(path)).includes(needle)) found.push(path);
    } catch {
      // SQLite side files can vanish while the app-server exits.
    }
  }
  return found;
}

/**
 * Smoke the bundled Codex binary: a thread stays on the login it started on,
 * and a new thread takes the login Codex runs on now.
 */
describe("Rome credits provider on the bundled Codex app-server", () => {
  it("bills each thread to the login it started on", async () => {
    const home = await mkdtemp(join(tmpdir(), "rome-codex-credits-"));
    const authorizations: string[] = [];
    let exhaustCredits = false;
    const gatewayTurnIds: unknown[] = [];
    let ownTurns = 0;
    const gateway = createServer((request, response) => {
      if (request.url === "/own/v1/responses") {
        ownTurns += 1;
        request.resume();
        response.writeHead(400).end();
        return;
      }
      if (request.method !== "POST" || request.url !== "/_internal/rome-credits/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      authorizations.push(request.headers.authorization ?? "");
      const metadata = request.headers["x-codex-turn-metadata"];
      gatewayTurnIds.push(
        typeof metadata === "string"
          ? (JSON.parse(metadata) as { turn_id?: unknown }).turn_id
          : null,
      );
      request.resume();
      if (exhaustCredits) {
        response.writeHead(402, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              type: "gateway_error",
              code: "insufficient_credits",
              message: "Rome credits are used up.",
            },
          }),
        );
        return;
      }
      const message = {
        type: "message",
        role: "assistant",
        id: `msg-${authorizations.length}`,
        content: [{ type: "output_text", text: "ok" }],
      };
      const events = [
        { type: "response.created", response: { id: `resp-${authorizations.length}` } },
        { type: "response.output_item.done", item: message },
        {
          type: "response.completed",
          response: {
            id: `resp-${authorizations.length}`,
            usage: {
              input_tokens: 1,
              input_tokens_details: null,
              output_tokens: 1,
              output_tokens_details: null,
              total_tokens: 2,
            },
          },
        },
      ];
      const body = events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
      response.writeHead(200, { "content-type": "text/event-stream" }).end(body);
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("mock gateway did not bind");

    await writeFile(
      join(home, "config.toml"),
      `model_provider = "own"
[model_providers.own]
name = "Own"
base_url = "http://127.0.0.1:${address.port}/own/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
    );

    const completions: Array<{ threadId: string; status: string }> = [];
    const turnErrors: unknown[] = [];
    const waiters: Array<() => void> = [];
    const binding: CodexThreadBinding = {
      onNotification(method, params) {
        if (method !== "turn/completed") return;
        const { threadId, turn } = params as { threadId: string; turn: { status: string } };
        completions.push({ threadId, status: turn.status });
        if (turn.status === "failed") turnErrors.push((turn as { error?: unknown }).error);
        waiters.shift()?.();
      },
      async onDynamicToolCall() {
        return { contentItems: [], success: false };
      },
      onExit() {},
    };
    const previousOrigin = process.env.PANTHEON_BASE_ORIGIN;
    process.env.PANTHEON_BASE_ORIGIN = `http://127.0.0.1:${address.port}`;
    // This mock listens where core's credits proxy would.
    const previousPort = process.env.INTERNAL_API_PORT;
    process.env.INTERNAL_API_PORT = String(address.port);
    const credits = { kind: "rome_credits", credentialId: "romeinst_test" } as const;
    const newManager = (login: CodexLoginChoice = credits) =>
      new CodexAppServerManager({
        cwd: home,
        env: {
          HOME: home,
          CODEX_HOME: home,
          PATH: process.env.PATH ?? "",
          [ROME_CREDITS_TOKEN_ENV]: TOKEN,
        },
        login,
      });
    const config: ThreadStartParams = {
      model: "gpt-5.6-terra",
      cwd: home,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      baseInstructions: "Integration-test thread; do not modify files.",
      config: { model_reasoning_summary: "detailed", hide_agent_reasoning: false },
      historyMode: "paginated",
      dynamicTools: null,
    };
    const startedTurnIds: unknown[] = [];
    const runTurn = async (manager: CodexAppServerManager, threadId: string) => {
      const completed = new Promise<void>((resolve) => waiters.push(resolve));
      const started = await manager.requestForThread<{ turn?: { id?: unknown } }>(
        threadId,
        Method.turnStart,
        {
          threadId,
          input: [{ type: "text", text: "Reply with ok.", text_elements: [] }],
        },
      );
      startedTurnIds.push(started?.turn?.id);
      await completed;
    };

    const manager = newManager();
    try {
      const { threadId } = await manager.openThread(config, binding);
      await runTurn(manager, threadId);

      manager.useLogin({ kind: "subscription" });
      manager.useLogin(credits);
      await runTurn(manager, threadId);

      // The real gateway response from #124 makes bundled Codex retain the
      // status and human message, but it drops the nested error.code.
      exhaustCredits = true;
      await runTurn(manager, threadId);

      expect(completions).toEqual([
        { threadId, status: "completed" },
        { threadId, status: "completed" },
        { threadId, status: "failed" },
      ]);
      expect(authorizations).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
      expect(isRomeCreditsExhaustedError(turnErrors[0])).toBe(true);
      // Rome reports the turn/start id on its usage event, and the gateway
      // records the header's turn_id. Rome Cloud joins credit charges on them.
      expect(startedTurnIds.every((id) => typeof id === "string")).toBe(true);
      expect(gatewayTurnIds).toEqual(startedTurnIds);

      // command/exec builds its env with the same shell environment policy
      // as the agent's shell tool, so it shows what an agent command sees.
      const shell = await manager.request<{ exitCode: number; stdout: string }>("command/exec", {
        command: ["sh", "-c", `printenv ${ROME_CREDITS_TOKEN_ENV}; echo exit=$?`],
        cwd: home,
        sandboxPolicy: { type: "dangerFullAccess" },
      });
      expect(shell.stdout).not.toContain(TOKEN);
      expect(shell.stdout.trim()).toBe("exit=1");

      manager.useLogin({ kind: "subscription" });
      const turn = { threadId, input: [{ type: "text", text: "Hi.", text_elements: [] }] };
      await expect(
        manager.requestForThread(threadId, Method.turnStart, turn, {
          expectedLogin: "subscription",
        }),
      ).rejects.toThrow(LoginChangedError);
      // The new thread's first turn fails, and a cold open still finds it.
      const moved = await manager.openThread(config, binding);
      await runTurn(manager, moved.threadId);
      expect(completions.at(-1)).toEqual({ threadId: moved.threadId, status: "failed" });
      manager.close();
      const reopened = newManager({ kind: "subscription" });
      try {
        const open = async (id: string) =>
          (await reopened.openThread(config, binding, id)).loginKind;
        expect(await open(threadId)).toBe("rome_credits");
        expect(await open(moved.threadId)).toBe("subscription");
      } finally {
        reopened.close();
      }
      expect(ownTurns).toBe(1);
      expect(authorizations).toHaveLength(3);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await filesContaining(home, TOKEN)).toEqual([]);
    } finally {
      manager.close();
      if (previousOrigin === undefined) delete process.env.PANTHEON_BASE_ORIGIN;
      else process.env.PANTHEON_BASE_ORIGIN = previousOrigin;
      if (previousPort === undefined) delete process.env.INTERNAL_API_PORT;
      else process.env.INTERNAL_API_PORT = previousPort;
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, 60_000);
});
