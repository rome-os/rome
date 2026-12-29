import { createManagedOpenCodeProvider } from "./managed.js";
import { NO_ROME_TOOLS } from "../../../domain/rome-tools.js";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "@rstest/core";

const entry = fileURLToPath(new URL("../../../../../opencode-worker/worker.ts", import.meta.url));
const model = "google-ai-plan/gemini-4-neon";
const system = "Fixture system message";

function chunk(
  content: string | null,
  tool_calls?: object[],
  report: boolean | "output-only" = true,
) {
  const delta =
    content === null ? {} : { role: "assistant", ...(tool_calls ? { tool_calls } : { content }) };
  return (
    "data: " +
    JSON.stringify({
      id: "mock",
      created: 1,
      object: "chat.completion.chunk",
      model,
      usage:
        report && content === null
          ? { prompt_tokens: report === "output-only" ? undefined : 17, completion_tokens: 3 }
          : undefined,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: content === null ? (tool_calls ? "tool_calls" : "stop") : null,
        },
      ],
    }) +
    "\n\n"
  );
}

it("streams from the parent, stops one turn and retains history after a clean close", async () => {
  const home = await mkdtemp(join(tmpdir(), "rome-worker-"));
  const sessionID = "ses_" + randomUUID();
  async function run(resume: boolean, usage: boolean | "output-only" = true) {
    const child = fork(entry, [], {
      cwd: home,
      execArgv: [],
      env: { HOME: home, PATH: process.env.PATH },
      silent: true,
    });
    const exit = once(child, "exit");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 75000);
    const events = on(child, "message", { close: ["exit"] });
    async function next(type: string, id?: string) {
      const result = await events.next();
      if (result.done) throw new Error("Worker exited before " + type);
      const [event] = result.value;
      expect(event.type).toBe(type);
      if (id) expect(event.id).toBe(id);
      return event;
    }
    async function turn(id: string, stop = false, usage: boolean | "output-only" = true) {
      child.send({ type: "prompt", id, text: "test" });
      const pending = new Set(["request", "consumed", "accepted"]);
      while (pending.size) {
        const result = await events.next();
        if (result.done) throw new Error("Worker exited during prompt");
        const [event] = result.value;
        expect(event.id).toBe(id);
        expect(pending.delete(event.type)).toBe(true);
        if (event.type === "request") {
          expect(event.body.model).toBe(model);
          expect(event.body.tools ?? []).toEqual([]);
          expect(event.body.messages[0]).toMatchObject({ role: "system", content: system });
          if (resume) {
            for (const prior of ["msg_one", "msg_three"])
              expect(event.body.messages).toContainEqual(
                expect.objectContaining({ role: "assistant", content: prior + " second" }),
              );
          }
        }
      }
      if (stop) {
        child.send({ type: "interrupt", id });
        await next("interrupted", id);
        return;
      }
      child.send({ type: "chunk", id: "msg_stale", text: chunk("stale") });
      child.send({ type: "chunk", id, text: chunk(id) });
      expect((await next("delta", id)).text).toBe(id);
      child.send({
        type: "chunk",
        id,
        text: chunk(" second") + chunk(null, undefined, usage) + "data: [DONE]\n\n",
      });
      child.send({ type: "chunk", id, text: "\n" });
      child.send({ type: "end", id });
      expect((await next("delta", id)).text).toBe(" second");
      if (usage !== true) return;
      const result = await next("result", id);
      expect(result.tokens).not.toHaveProperty("lastInput");
      expect(result).toMatchObject({
        text: id + " second",
        tokens: { input: 17, output: 3 },
      });
    }
    try {
      child.send({ type: "open", sessionID, model, system, resume });
      expect((await next("ready")).sessionID).toBe(sessionID);
      if (!resume && usage === true) {
        const id = "msg_early";
        child.send({ type: "prompt", id, text: "cancel" });
        child.send({ type: "interrupt", id });
        await next("accepted", id);
        const seen = new Set<string>();
        for (;;) {
          const event = await events.next();
          if (event.done) throw new Error("Worker exited before interrupt");
          const [item] = event.value;
          expect(item.id).toBe(id);
          if (item.type === "interrupted") break;
          expect(["consumed", "request"]).toContain(item.type);
          seen.add(item.type);
        }
        expect(seen.has("consumed")).toBe(true);
      }
      if (usage !== true) {
        await turn("msg_missing" + String(usage), false, usage);
        expect(await exit).toEqual([1, null]);
        return;
      }
      if (resume) {
        await turn("msg_four");
      } else {
        await turn("msg_one");
        await turn("msg_two", true);
        child.send({ type: "end", id: "msg_two" });
        await turn("msg_three");
      }
      child.send({ type: "close" });
      await next("closed");
      expect(await exit).toEqual([0, null]);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exit;
    }
  }
  try {
    await run(false);
    await run(true);
    await run(true, false);
    await rm(home, { recursive: true });
    await mkdir(home, { mode: 0o700 });
    await run(false, "output-only");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 180000);

it("binds direct calls, parks a card and refuses a replay on restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "rome-tool-worker-"));
  const sessionID = "ses_" + randomUUID();
  const name = "rome_actions_probe";
  const tools = [
    {
      name,
      description: "Probe",
      input: {
        type: "object",
        properties: { limit: { type: "integer" } },
        additionalProperties: false,
      },
    },
  ];
  async function run(resume: boolean) {
    const child = fork(entry, [], {
      cwd: home,
      execArgv: [],
      env: { HOME: home, PATH: process.env.PATH },
      silent: true,
    });
    const exit = once(child, "exit");
    const events = on(child, "message", { close: ["exit"] });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 75000);
    async function next() {
      const value = await events.next();
      if (value.done) throw new Error("Unexpected exit");
      return value.value[0];
    }
    async function begin(id: string, calls: string[], args = "{}", tool = name) {
      child.send({ type: "prompt", id, text: "test" });
      const remaining = new Set(["accepted", "consumed", "request"]);
      while (remaining.size) {
        const message = await next();
        expect(message.id).toBe(id);
        expect(remaining.delete(message.type)).toBe(true);
        if (message.type === "request") {
          expect(message.body.tools).toMatchObject([{ function: { name } }]);
          if (id === "msg_read") {
            expect(
              message.body.messages.some(
                (m: { content: unknown }) => m.content === "write succeeded",
              ),
            ).toBe(true);
            expect(
              message.body.messages
                .filter((m: { role: string }) => m.role === "user")
                .every((m: { content: unknown }) => m.content === "test"),
            ).toBe(true);
          }
          if (resume) expect(JSON.stringify(message.body.messages)).toContain("pendingApproval");
        }
      }
      const tool_calls = calls.map((id, index) => ({
        index,
        id,
        type: "function",
        function: { name: tool, arguments: args },
      }));
      const text =
        chunk("", tool_calls) +
        chunk(null, tool_calls).replace(
          '"tool_calls"',
          args === "{" ? '"length"' : '"tool_calls"',
        ) +
        "data: [DONE]\n\n";
      child.send({ type: "chunk", id, text });
      if (id !== "msg_committed") child.send({ type: "end", id });
    }
    try {
      child.send({ type: "open", sessionID, model, system, tools, resume });
      const ready = await next();
      expect(ready).toMatchObject({ type: "ready", sessionID });
      expect(ready.usedIDs.sort()).toEqual(
        resume
          ? [
              "cancel",
              "card",
              "committed",
              "empty",
              "error",
              "filtered",
              ...Array.from({ length: 7 }, (_, i) => "final" + (i + 1)),
              "invalid",
              ...Array.from({ length: 8 }, (_, i) => "limit" + (i + 1)),
              "output",
              "read",
              "reasoning",
              "repaired",
              "sibling",
              "truncated",
              "unknown",
              "zero",
            ]
          : [],
      );
      if (resume) {
        await begin("msg_replay", ["card"]);
        expect((await events.next()).done).toBe(true);
        expect(await exit).toEqual([1, null]);
        return;
      }
      await begin("msg_cancel", ["cancel"]);
      expect(await next()).toMatchObject({ type: "tool", callID: "cancel" });
      child.send({ type: "interrupt", id: "msg_cancel" });
      expect(await next()).toMatchObject({
        type: "interrupted",
        id: "msg_cancel",
        tokens: { input: 17, output: 3 },
      });
      await begin("msg_unknown", ["unknown"], "{}", "unregistered");
      expect(await next()).toMatchObject({ type: "blocked", reason: "invalid_tool_input" });
      await begin("msg_truncated", ["truncated"], "{");
      expect(await next()).toMatchObject({
        type: "blocked",
        reason: "invalid_tool_input",
        tokens: { input: 17, output: 3 },
      });
      for (const [key, limit] of [
        ["invalid", "bad"],
        ["repaired", "20"],
      ] as const) {
        await begin("msg_" + key, [key], JSON.stringify({ limit }));
        expect(await next()).toMatchObject({ type: "blocked", reason: "invalid_tool_input" });
      }
      await begin("msg_error", ["error"]);
      const errorCall = await next();
      child.send({
        type: "tool_reply",
        id: errorCall.id,
        messageID: errorCall.messageID,
        callID: "error",
        error: true,
        pause: false,
        text: "Not found",
      });
      const retry = await next();
      expect(retry.type).toBe("request");
      expect(JSON.parse(retry.body.messages.at(-1).content)).toEqual({
        error: { type: "unknown", message: "Not found" },
        content: [],
      });
      child.send({ type: "interrupt", id: "msg_error" });
      expect(await next()).toMatchObject({ type: "interrupted", tokens: { input: 17, output: 3 } });
      for (const [callID, answer, reason] of [
        ["empty", "  ", "empty_response"],
        ["zero", "", "empty_response"],
        ["output", "part", "output_limit"],
        ["reasoning", "", "output_limit"],
        ["filtered", "safe", "content_filter"],
      ] as const) {
        await begin("msg_" + callID, [callID]);
        const call = await next();
        child.send({
          type: "tool_reply",
          id: call.id,
          messageID: call.messageID,
          callID,
          error: false,
          pause: false,
          text: "(no tool output)",
        });
        const follow = await next();
        expect(follow.body.messages.at(-1).content).toBe("(no tool output)");
        let last =
          reason === "content_filter"
            ? chunk(null).replace('"stop"', '"content_filter"')
            : reason === "output_limit"
              ? chunk(null).replace('"stop"', '"length"')
              : chunk(null);
        if (callID === "zero")
          last = last.replace('"completion_tokens":3', '"completion_tokens":0');
        if (callID === "reasoning")
          last = last.replace(
            '"completion_tokens":3',
            '"completion_tokens":3,"completion_tokens_details":{"reasoning_tokens":3}',
          );
        child.send({
          type: "chunk",
          id: call.id,
          step: 2,
          text: chunk(answer) + last + "data: [DONE]\n\n",
        });
        child.send({ type: "end", id: call.id, step: 2 });
        let event = await next();
        if (event.type === "delta") event = await next();
        expect(event).toMatchObject({
          type: "blocked",
          reason,
          tokens: {
            input: 34,
            output: callID === "reasoning" || callID === "zero" ? 3 : 6,
            reasoning: callID === "reasoning" ? 3 : 0,
            lastInput: 17,
          },
        });
      }
      await begin("msg_committed", ["committed"]);
      const committed = await next();
      child.send({
        type: "tool_reply",
        id: committed.id,
        messageID: committed.messageID,
        callID: "committed",
        error: false,
        pause: false,
        text: "write succeeded",
      });
      child.send({ type: "interrupt", id: committed.id });
      let done = await next();
      if (done.type === "request") done = await next();
      expect(done.type).toBe("interrupted");
      await begin("msg_read", ["read"]);
      const read = await next();
      expect(read).toMatchObject({ type: "tool", id: "msg_read", name, input: {}, callID: "read" });
      child.send({
        type: "tool_reply",
        id: read.id,
        messageID: read.messageID,
        callID: "read",
        error: false,
        pause: false,
        text: "found".repeat(14000),
      });
      const follow = await next();
      expect(follow).toMatchObject({ type: "request", id: read.id, step: 2 });
      expect(follow.body.messages.at(-1).content).toBe("found".repeat(14000));
      child.send({ type: "chunk", id: read.id, text: chunk("stale") });
      child.send({
        type: "chunk",
        id: read.id,
        step: 2,
        text: chunk("final") + chunk(null) + "data: [DONE]\n\n",
      });
      child.send({ type: "end", id: read.id, step: 2 });
      expect(await next()).toMatchObject({ type: "delta", text: "final" });
      expect(await next()).toMatchObject({
        type: "result",
        text: "final",
        tokens: { input: 34, output: 6, lastInput: 17 },
      });
      for (const prefix of ["limit", "final"]) {
        await begin("msg_" + prefix, [prefix + "1"]);
        for (let step = 1; step < 8; step++) {
          const call = await next();
          expect(call).toMatchObject({ type: "tool", callID: prefix + step });
          child.send({
            type: "tool_reply",
            id: call.id,
            messageID: call.messageID,
            callID: call.callID,
            error: false,
            pause: false,
            text: "ok",
          });
          expect(await next()).toMatchObject({ type: "request", step: step + 1 });
          const calls = [
            {
              index: 0,
              id: prefix + (step + 1),
              type: "function",
              function: { name, arguments: "{}" },
            },
          ];
          child.send({
            type: "chunk",
            id: call.id,
            step: step + 1,
            text:
              (prefix === "final" && step === 7
                ? chunk("partial") + chunk(null).replace('"stop"', '"length"')
                : chunk("", calls) + chunk(null, calls)) + "data: [DONE]\n\n",
          });
          child.send({ type: "end", id: call.id, step: step + 1 });
        }
        let terminal = await next();
        if (terminal.type === "delta") terminal = await next();
        expect(terminal).toMatchObject({
          type: "blocked",
          reason: prefix === "final" ? "output_limit" : "step_limit",
          tokens: { input: 136, output: 24 },
        });
      }
      await begin("msg_card", ["card", "sibling"]);
      const pair = [await next(), await next()];
      expect(pair.map((call) => call.callID).sort()).toEqual(["card", "sibling"]);
      for (const call of pair) {
        const error = call.callID !== "card";
        child.send({
          type: "tool_reply",
          id: call.id,
          callID: call.callID,
          messageID: call.messageID,
          error,
          pause: true,
          text: error ? "Denied" : JSON.stringify({ pendingApproval: true }),
        });
      }
      expect(await next()).toMatchObject({ type: "paused", id: "msg_card" });
      child.send({ type: "close" });
      expect(await next()).toEqual({ type: "closed" });
      expect(await exit).toEqual([0, null]);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exit;
    }
  }
  try {
    await run(false);
    await run(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 165000);

it("accounts the gateway receipt once even if the worker dies before DONE", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-worker-crash-"));
  const owner = new AbortController();
  try {
    const provider = createManagedOpenCodeProvider({
      root,
      entry,
      signal: owner.signal,
      allowed: () => false,
      route: () => ({
        model,
        billingScope: "test",
        async *stream() {
          yield chunk("draft");
          const frame = chunk(null).replaceAll("\n", "\r\n");
          yield frame.slice(0, -1);
          yield frame.slice(-1) + frame;
          // Kill the real child after receipt but before the end of the stream.
          owner.abort();
        },
      }),
    });
    const session = await provider.openSession({
      config: { model, workingDir: root, systemPrompt: system, builtinTools: [] },
      thread: { kind: "new" },
      tools: NO_ROME_TOOLS,
    });
    await session.sendUserInput({ text: "test" });
    const events = [];
    for await (const e of session.events) events.push(e);
    expect(events.filter((e) => e.type === "error")).toMatchObject([
      {
        accounting: {
          provider: "opencode",
          model,
          stop: { reason: "error" },
          usage: { inputTokens: 17, outputTokens: 3 },
        },
      },
    ]);
    expect(
      events.some((e) => e.type === "result" || (e.type === "text" && e.turnPhase === "final")),
    ).toBe(false);
    await session.close();
  } finally {
    owner.abort();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
