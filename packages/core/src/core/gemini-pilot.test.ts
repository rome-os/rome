import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, rs } from "@rstest/core";
import { NO_ROME_TOOLS } from "../agent/index.js";
import { createGeminiPilot, readReply } from "./gemini-pilot.js";
import { googlePlanCli, neon } from "./google-plan-cli.js";

it("uses only the CLI for login, restored Neon turns and logout", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rome-plan-test-")));
  const binary = join(root, "fixture");
  // A local process with a synthetic redirect and an empty marker, not a Google account.
  await writeFile(
    binary,
    `#!${process.execPath}
 const fs=require("node:fs");
 const args=process.argv.slice(2);
 const check=require("node:assert/strict");
 check.deepEqual(args.splice(0,3),["--standalone","--log-level","none"]);
 const action=args.join(" ");
 const saved="signed-in";
 if(action==="--version")console.log("opencode v2.6.7");
 else if(action==="auth login google-ai-plan --method google"){
   console.log("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A12345%2Foauth2callback&state=test");
   console.log("paste the URL it was redirected to");
   process.stdin.once("data",line=>{
     check.equal(line.toString().trim(),"http://127.0.0.1:12345/oauth2callback?state=test&code=fixture");
     fs.writeFileSync(saved,"");process.exit(0)
   });
 }else if(action==="auth list --format json")console.log(JSON.stringify(fs.existsSync(saved)?[{id:"google-ai-plan",connections:(fs.existsSync("multiple")?["fixture","other"]:["fixture"]).map(id=>({id,type:"credential",method:"oauth"}))}]:[]));
 else if(action==="models")console.log("google-ai-plan/gemini-helium\\ngoogle-ai-plan/gemini-4-neon");
 else if(action==="auth logout google-ai-plan fixture") fs.unlinkSync(saved);
 else if(args[0]==="run"){
   check.equal(args[args.indexOf("--model")+1],"google-ai-plan/gemini-4-neon");
   check.notEqual(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).agents.rome.steps,1);
   check.equal(fs.readFileSync(0,"utf8"),"hello");
   check.equal(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).policies.find(p=>p.action==="tool.use").effect,"deny");
   const sessionID=args[args.indexOf("--session")+1];
   for(const type of ["step_start","text","step_finish"])
     console.log(JSON.stringify({type,sessionID,part:{sessionID,messageID:"one",reason:"stop",text:"hi",tokens:{input:4,output:2,reasoning:1,cache:{read:0,write:0}}}}));
 }else process.exit(1);
 `,
    { mode: 0o700 },
  );
  const start = async () => {
    const pilot = createGeminiPilot(await googlePlanCli(join(root, "home"), binary));
    await pilot.restore();
    return pilot;
  };
  const first = await start();
  try {
    expect(first.models.size).toBe(0);
    await first.connection.start();
    await first.connection.start();
    expect(
      await first.connection.connect(
        "http://127.0.0.1:12345/oauth2callback?state=other&code=wrong",
      ),
    ).toBe(false);
    await first.connection.start();
    expect(await first.connection.connect("http://127.0.0.1:12345/oauth2callback?state=test")).toBe(
      false,
    );
    await first.connection.start();
    expect(
      await first.connection.connect(
        "http://127.0.0.1:4321/oauth2callback?state=test&code=fixture",
      ),
    ).toBe(false);
    await first.connection.start();
    expect(
      await first.connection.connect(
        "http://127.0.0.1:12345/oauth2callback?state=test&code=fixture",
      ),
    ).toBe(true);
    first.close();
    const marker = join(root, "home", "empty", "multiple");
    await writeFile(marker, "");
    const ambiguous = await start();
    expect(ambiguous.connection.status().connected).toBe(true);
    expect(ambiguous.models.size).toBe(0);
    ambiguous.close();
    await rm(marker);
    const recovered = createGeminiPilot(await googlePlanCli(join(root, "home"), binary));
    expect(await recovered.connection.start()).toBeUndefined();
    expect(recovered.models.has(neon)).toBe(true);
    recovered.close();
    const restored = await start();
    try {
      expect([...restored.models]).toEqual([neon]);
      const conn = restored.connection;
      expect(conn.admit("chat", conn.revision())).toBe(true);
      const session = await restored.provider.openSession({
        config: { model: neon, workingDir: root, systemPrompt: "Rome", builtinTools: [] },
        tools: NO_ROME_TOOLS,
        thread: { kind: "new" },
      });
      const openCodePermit = conn.permit("chat");
      try {
        await expect(session.sendUserInput({ text: "system" })).rejects.toThrow();
        await session.sendUserInput({ text: "hello", openCodePermit });
        const events = session.events[Symbol.asyncIterator]();
        expect((await events.next()).value).toMatchObject({
          type: "text",
          turnPhase: "final",
          content: "hi",
        });
        expect((await events.next()).value).toMatchObject({
          type: "result",
          accounting: { model: neon, usage: { outputTokens: 3 } },
        });
        await expect(session.sendUserInput({ text: "again", openCodePermit })).rejects.toThrow();
      } finally {
        await session.close();
      }
      await conn.disconnect();
      expect(conn.permit("chat")).toBeUndefined();
      expect(restored.models.size).toBe(0);
    } finally {
      restored.close();
    }
  } finally {
    first.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("does not promote incomplete CLI output", () => {
  const part = { sessionID: "s", messageID: "m", text: "draft" };
  const lines = ["step_start", "text"]
    .map((type) => JSON.stringify({ type, sessionID: "s", part }))
    .join("\n");
  expect(() => readReply(lines, "s")).toThrow();
});

it.each(["one", "two"])("only delivers the successful retry (%s)", (messageID) => {
  const line = (type: string, id: string, text = "") =>
    JSON.stringify({
      sessionID: "s",
      type,
      part: {
        messageID: id,
        sessionID: "s",
        text,
        reason: "stop",
        tokens: { input: 8, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
  const output = [
    line("step_start", "one"),
    line("text", "one", "draft"),
    JSON.stringify({ type: "retry", sessionID: "s", messageID: "one", attempt: 1 }),
    ...(messageID === "two" ? [line("step_start", messageID)] : []),
    line("text", messageID, "answer"),
    line("step_finish", messageID),
  ].join("\n");
  expect(readReply(output, "s").content).toBe("answer");
});

it("recognizes automatic loopback success, resumes clean sessions and quarantines uncertain turns", async () => {
  let finish!: (saved: boolean) => void;
  const exit = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let saved = false;
  let malformed = false;
  const pilot = createGeminiPilot({
    account: async () => (saved ? { id: "test", available: true } : undefined),
    login: async () => ({
      url: "https://accounts.google.com/example",
      exit,
      complete: async () => false,
    }),
    logout: async () => {
      saved = false;
    },
    run: async (sessionID, _, _resume, _signal, dispatch) => {
      dispatch();
      if (malformed) return "";
      return ["step_start", "text", "step_finish"]
        .map((type) =>
          JSON.stringify({
            type,
            sessionID,
            part: {
              sessionID,
              messageID: "ok",
              reason: "stop",
              text: "answer",
              tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          }),
        )
        .join("\n");
    },
  });
  try {
    const conn = pilot.connection;
    await conn.start();
    saved = true;
    finish(true);
    await rs.waitFor(() => expect(conn.status().connected).toBe(true));
    conn.admit("chat", conn.revision());
    const open = (resume?: string) =>
      pilot.provider.openSession({
        config: { model: neon, workingDir: "/tmp", systemPrompt: "Rome", builtinTools: [] },
        tools: NO_ROME_TOOLS,
        thread: resume ? { kind: "resume", modelThreadId: resume } : { kind: "new" },
      });
    const first = await open();
    await first.sendUserInput({
      text: "one",
      inputId: "first",
      openCodePermit: conn.permit("chat"),
    });
    const it = first.events[Symbol.asyncIterator]();
    expect((await it.next()).value).toMatchObject({ type: "input_status", state: "consumed" });
    await it.next();
    expect((await it.next()).value).toMatchObject({ type: "result" });
    await first.close();
    const next = await open(first.modelThreadId);
    malformed = true;
    await next.sendUserInput({
      text: "two",
      inputId: "second",
      openCodePermit: conn.permit("chat"),
    });
    const failure = await next.events[Symbol.asyncIterator]().next();
    expect(failure.value).toMatchObject({ type: "error" });
    await next.close();
    await expect(open(first.modelThreadId)).rejects.toThrow();
  } finally {
    pilot.close();
  }
});
