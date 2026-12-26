import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "@rstest/core";

const entry = fileURLToPath(new URL("./worker.ts", import.meta.url));
const model = "google/gemini-3.8-flash";
const system = "Fixture system message";

function chunk(content: string | null) {
  const delta = content === null ? {} : { role: "assistant", content };
  return (
    "data: " +
    JSON.stringify({
      id: "mock",
      created: 1,
      object: "chat.completion.chunk",
      model,
      usage:
        content === null
          ? { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 }
          : undefined,
      choices: [{ index: 0, delta, finish_reason: content === null ? "stop" : null }],
    }) +
    "\n\n"
  );
}

it("streams from the parent, stops one turn and retains history after a clean close", async () => {
  const home = await mkdtemp(join(tmpdir(), "rome-worker-"));
  const sessionID = "ses_" + randomUUID();
  async function run(resume: boolean) {
    const child = fork(entry, [], {
      cwd: home,
      execArgv: [],
      env: { HOME: home, PATH: process.env.PATH },
      silent: true,
    });
    const exit = once(child, "exit");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 45000);
    const events = on(child, "message", { close: ["exit"] });
    async function next(type: string, id?: string) {
      const result = await events.next();
      if (result.done) throw new Error("Worker exited before " + type);
      const [event] = result.value;
      expect(event.type).toBe(type);
      if (id) expect(event.id).toBe(id);
      return event;
    }
    async function turn(id: string, stop = false) {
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
          if (resume)
            expect(event.body.messages).toContainEqual(
              expect.objectContaining({ role: "assistant", content: "first second" }),
            );
        }
      }
      if (stop) {
        child.send({ type: "interrupt", id });
        await next("interrupted", id);
        return;
      }
      child.send({ type: "chunk", id: "msg_stale", text: chunk("stale") });
      child.send({ type: "chunk", id, text: chunk("first") });
      expect((await next("delta", id)).text).toBe("first");
      child.send({ type: "chunk", id, text: chunk(" second") + chunk(null) + "data: [DONE]\n\n" });
      child.send({ type: "end", id });
      expect((await next("delta", id)).text).toBe(" second");
      expect(await next("result", id)).toMatchObject({
        text: "first second",
        tokens: { input: 17, output: 3 },
      });
    }
    try {
      child.send({ type: "open", sessionID, model, system, resume });
      expect((await next("ready")).sessionID).toBe(sessionID);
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
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 100000);
