import { expect, it, rs } from "@rstest/core";
import type { ModelSessionParams, ModelTurnResultEvent } from "../../../domain/model-port.js";
import { NO_ROME_TOOLS } from "../../../domain/rome-tools.js";
import { type OpenCodeDriver, openCodeProvider } from "./provider.js";

const params: ModelSessionParams = {
  config: {
    model: "google-ai-plan/gemini-4-neon",
    systemPrompt: "Rome",
    workingDir: "/tmp",
    builtinTools: [],
  },
  thread: { kind: "new" },
  tools: NO_ROME_TOOLS,
};
const result: ModelTurnResultEvent = {
  type: "result",
  content: "done",
  reasoningEffort: "default",
};
const input = { text: "prompt", inputId: "one" };
type Thread = Parameters<Parameters<OpenCodeDriver>[1]>[0];
function fixture(run: Thread["run"]) {
  const driver = rs.fn<OpenCodeDriver>(async (_request, use) => {
    await use({ sessionID: "original", run });
  });
  return { ...openCodeProvider(driver), driver };
}

it("keeps one event stream across a stop and a follow-up", async () => {
  const provider = fixture(async (turn) => {
    turn.accepted();
    if (turn.inputId === "one") {
      if (!turn.stop.aborted)
        await new Promise<void>((r) =>
          turn.stop.addEventListener("abort", () => r(), { once: true }),
        );
      return { ...result, content: "" };
    }
    turn.emit({ type: "text_delta", content: "do" });
    return result;
  });
  const session = await provider.openSession({
    ...params,
    thread: { kind: "resume", modelThreadId: "original" },
  });
  expect(session.providerId).toBe("opencode");
  expect(session.modelThreadId).toBe("original");
  expect(provider.driver.mock.calls[0][0]).toEqual({
    model: params.config.model,
    system: "Rome",
    workingDir: "/tmp",
    resume: "original",
  });
  const events = session.events[Symbol.asyncIterator]();
  await session.sendUserInput(input);
  await expect(session.sendUserInput(input)).rejects.toThrow("busy");
  await session.interrupt();
  expect((await events.next()).value).toEqual({ ...result, content: "" });
  await session.sendUserInput({ ...input, inputId: "two" });
  expect((await events.next()).value).toEqual({ type: "text_delta", content: "do" });
  expect((await events.next()).value).toEqual(result);
  await Promise.all([session.close(), session.close()]);
  expect((await events.next()).done).toBe(true);
  await expect(session.sendUserInput(input)).rejects.toThrow("closed");
});

it("fails a send before acceptance without a duplicate terminal", async () => {
  const session = await fixture(async (turn) => {
    turn.onWorkerDispatch?.();
    throw new Error("private payload");
  }).openSession(params);
  const onWorkerDispatch = rs.fn();
  await expect(session.sendUserInput({ ...input, onWorkerDispatch })).rejects.toThrow(
    /^OpenCode session stopped unexpectedly/,
  );
  expect(onWorkerDispatch).toHaveBeenCalledOnce();
  expect((await session.events[Symbol.asyncIterator]().next()).done).toBe(true);
  expect(session.needsNewThread).not.toBe(true);
  await Promise.all([session.close(), session.close()]);
});

it("fails an accepted send with one terminal and ends the stream", async () => {
  const session = await fixture(async (turn) => {
    turn.accepted();
    throw new Error("private payload");
  }).openSession(params);
  const events = session.events[Symbol.asyncIterator]();
  await session.sendUserInput(input);
  expect((await events.next()).value).toEqual({
    type: "error",
    error: "OpenCode session stopped unexpectedly. Start a new chat to continue.",
  });
  expect((await events.next()).done).toBe(true);
  await expect(session.sendUserInput(input)).rejects.toThrow("closed");
});

it("refuses a different resumed thread", async () => {
  await expect(
    fixture(async () => result).openSession({
      ...params,
      thread: { kind: "resume", modelThreadId: "wrong" },
    }),
  ).rejects.toThrow("stopped");
});

it("closes an idle session if the worker exits", async () => {
  const session = await openCodeProvider(async (_request, use) => {
    void use({ sessionID: "original", run: async () => result });
    throw new Error("gone");
  }).openSession(params);
  expect((await session.events[Symbol.asyncIterator]().next()).done).toBe(true);
  await expect(session.sendUserInput(input)).rejects.toThrow("closed");
});

it("never silently drops a requested capability or changes a model", async () => {
  const provider = fixture(async () => result);
  for (const change of [
    { model: "unknown" },
    { builtinTools: ["Bash"] },
    { outputSchema: {} },
    { reasoningEffort: "high" as const },
    { externalMcpServers: { service: { command: "unused", args: [] } } },
  ]) {
    await expect(
      provider.openSession({ ...params, config: { ...params.config, ...change } }),
    ).rejects.toThrow();
  }
  await expect(
    provider.openSession({
      ...params,
      tools: {
        ...NO_ROME_TOOLS,
        listTools: () => [{ name: "read", description: "read", inputSchema: {} }],
      },
    }),
  ).rejects.toThrow();
  expect(provider.driver).not.toHaveBeenCalled();
  const session = await provider.openSession(params);
  for (const extra of [
    { images: ["a"] },
    { injectedToolResult: { toolUseId: "test", content: "" } },
    { reasoningEffort: "low" as const },
  ]) {
    await expect(session.sendUserInput({ ...input, ...extra })).rejects.toThrow("Unsupported");
  }
  await session.close();
});

it("keeps concurrent tool callbacks on their own session", async () => {
  const provider = openCodeProvider({
    bindTools(tools) {
      return async (_request, use) => {
        await use({
          sessionID: tools.listTools("actions")[0].name,
          async run(turn) {
            turn.accepted();
            const output = await tools.callTool("actions", "read", {});
            return { ...result, content: output.content[0].text };
          },
        });
      };
    },
  });
  async function run(name: string) {
    const session = await provider.openSession({
      ...params,
      tools: {
        listTools: () => [{ name, description: name, inputSchema: {} }],
        callTool: async () => ({ content: [{ type: "text", text: name }] }),
      },
    });
    expect(session.modelThreadId).toBe(name);
    await session.sendUserInput(input);
    const event = await session.events[Symbol.asyncIterator]().next();
    expect(event.value).toEqual({ ...result, content: name });
    await session.close();
  }
  await Promise.all([run("one"), run("two")]);
});

it("sanitizes synchronous binder and driver failures", async () => {
  function fail(): never {
    throw new Error("upstream request details");
  }
  for (const source of [fail, { bindTools: fail }]) {
    await expect(openCodeProvider(source).openSession(params)).rejects.toThrow(
      /^OpenCode session stopped unexpectedly/,
    );
  }
});

it("does not authorize a fresh thread after a failed cold resume", async () => {
  const driver = rs.fn<OpenCodeDriver>(async (request, use) => {
    void use({ sessionID: request.resume!, run: async () => result });
    throw new Error("unknown outcome");
  });
  const session = await openCodeProvider(driver).openSession({
    ...params,
    thread: { kind: "resume", modelThreadId: "original" },
  });
  expect((await session.events[Symbol.asyncIterator]().next()).done).toBe(true);
  expect(session.needsNewThread).not.toBe(true);
  await expect(session.sendUserInput(input)).rejects.toThrow("closed");
  expect(driver).toHaveBeenCalledTimes(1);
});
