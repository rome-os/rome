import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "@rstest/core";

const entry = fileURLToPath(new URL("../../../../../opencode-worker/worker.ts", import.meta.url));
const model = "google/gemini-3.8-flash";
const system = "Fixture system message";

function chunk(content: string | null, report: boolean | "output-only" = true) {
  const delta = content === null ? {} : { role: "assistant", content };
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
      choices: [{ index: 0, delta, finish_reason: content === null ? "stop" : null }],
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
        text: chunk(" second") + chunk(null, usage) + "data: [DONE]\n\n",
      });
      child.send({ type: "chunk", id, text: "\n" });
      child.send({ type: "end", id });
      expect((await next("delta", id)).text).toBe(" second");
      if (usage !== true) return;
      expect(await next("result", id)).toMatchObject({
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
