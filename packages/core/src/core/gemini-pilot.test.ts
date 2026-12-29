import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, rs } from "@rstest/core";
import { NO_ROME_TOOLS } from "../agent/index.js";
import { createGeminiPilot, readReply } from "./gemini-pilot.js";
import { googlePlanCli, neon } from "./google-plan-cli.js";

function openChat(pilot: ReturnType<typeof createGeminiPilot>, resume?: string) {
  return pilot.provider.openSession({
    config: { model: neon, workingDir: "/tmp", systemPrompt: "Rome", builtinTools: [] },
    tools: NO_ROME_TOOLS,
    thread: resume ? { kind: "resume", modelThreadId: resume } : { kind: "new" },
  });
}

async function unexpected(): Promise<never> {
  throw Error("unexpected CLI call");
}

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
 check.ok(!process.cwd().includes(process.env.HOME));
 check.ok(!process.env.TMPDIR.includes(process.env.HOME));
 process.chdir(process.env.HOME);
 const saved="signed-in";
 if(action==="--version")console.log("opencode v2.6.7");
 else if(action==="auth login google-ai-plan --method google"){
   console.log("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A12345%2Foauth2callback&state=test");
   console.log("paste the URL it was redirected to");
   process.stdin.once("data",line=>{
     check.equal(line.toString().trim(),"http://127.0.0.1:12345/oauth2callback?state=test&code=fixture");
     fs.writeFileSync(saved,"");fs.writeFileSync("slow","");process.exit(0)
   });
 }else if(action==="auth list --format json" && fs.existsSync("slow")){fs.unlinkSync("slow"); console.log("[]");}
 else if(action==="auth list --format json" && fs.existsSync("fail-logout"))console.log("[]");
 else if(action==="auth list --format json")console.log(JSON.stringify(fs.existsSync(saved)?[{id:"google-ai-plan",connections:(fs.existsSync("multiple")?["other","fixture"]:[fs.existsSync("changed")?"different":"fixture"]).map(id=>({id,type:"credential",method:"oauth"}))}]:[]));
 else if(action==="models")console.log("google-ai-plan/gemini-helium\\ngoogle-ai-plan/gemini-4-neon");
 else if(action==="auth logout google-ai-plan other")fs.unlinkSync("multiple");
 else if(action==="auth logout google-ai-plan fixture" && fs.existsSync("fail-logout"))process.exit(1);
 else if(action==="auth logout google-ai-plan fixture") fs.unlinkSync(saved);
 else if(args[0]==="run"){
   check.equal(args[args.indexOf("--model")+1],"google-ai-plan/gemini-4-neon");
   check.notEqual(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).agents.rome.steps,1);
   check.equal(fs.readFileSync(0,"utf8"),"hello");
   check.equal(JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).policies.find(p=>p.action==="tool.use").effect,"deny");
   const sessionID=args[args.indexOf("--session")+1];
   if(fs.existsSync("quota")){
     console.log(JSON.stringify({type:"error",sessionID,error:{message:"You've reached your monthly Google AI Ultra allowance in third-party apps. private details"}}));
     process.exitCode=1;
     return;
   }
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
    const paste = async (value: string, pilot = first) => {
      const auth = await pilot.connection.start();
      if (!auth) throw Error("Missing login");
      return pilot.connection.connect(value, auth.attemptId);
    };
    expect(await paste("http://127.0.0.1:12345/oauth2callback?state=other&code=wrong")).toBe(false);
    expect(await paste("http://127.0.0.1:12345/oauth2callback?state=test")).toBe(false);
    expect(await paste("http://127.0.0.1:4321/oauth2callback?state=test&code=fixture")).toBe(false);
    expect(await paste("http://127.0.0.1:12345/oauth2callback?state=test&code=fixture")).toBe(true);
    first.close();
    const marker = join(root, "home", "multiple");
    await writeFile(marker, "");
    const ambiguous = await start();
    expect(ambiguous.connection.status().connected).toBe(true);
    expect(ambiguous.models.size).toBe(0);
    await ambiguous.connection.disconnect(ambiguous.connection.revision());
    expect(ambiguous.connection.status().cleanupOnly).toBe(true);
    expect(ambiguous.models.size).toBe(0);
    ambiguous.close();
    await writeFile(join(root, "home", "slow"), "");
    const remaining = await start();
    await remaining.connection.refresh();
    expect(remaining.models.size).toBe(0);
    expect(remaining.connection.status().cleanupOnly).toBe(true);
    const failure = join(root, "home", "fail-logout");
    await writeFile(failure, "");
    await expect(
      remaining.connection.disconnect(remaining.connection.revision()),
    ).rejects.toThrow();
    expect(remaining.connection.status().cleanupOnly).toBe(true);
    await remaining.connection.refresh();
    remaining.close();
    await rm(failure);
    const recovered = await start();
    expect(recovered.models.size).toBe(0);
    expect(recovered.connection.status().cleanupOnly).toBe(true);
    await recovered.connection.disconnect(recovered.connection.revision());
    expect(recovered.connection.status().connected).toBe(false);
    expect(
      await paste("http://127.0.0.1:12345/oauth2callback?state=test&code=fixture", recovered),
    ).toBe(true);
    expect(recovered.models.has(neon)).toBe(true);
    recovered.close();
    const restored = await start();
    try {
      expect([...restored.models]).toEqual([neon]);
      const conn = restored.connection;
      expect(conn.admit("chat", conn.revision())).toBe(true);
      const session = await openChat(restored);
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
      await writeFile(join(root, "home", "quota"), "");
      const limited = await openChat(restored);
      try {
        await limited.sendUserInput({
          text: "hello",
          inputId: "quota",
          openCodePermit: conn.permit("chat"),
        });
        expect((await limited.events[Symbol.asyncIterator]().next()).value).toEqual({
          type: "error",
          error: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
        });
      } finally {
        await limited.close();
      }
      await writeFile(join(root, "home", "slow"), "");
      await conn.refresh();
      expect(restored.models.has(neon)).toBe(true);
      await writeFile(join(root, "home", "changed"), "");
      await conn.refresh();
      expect(restored.models.size).toBe(0);
      const reboot = await start();
      expect(reboot.connection.status().cleanupOnly).toBe(true);
      expect(reboot.models.size).toBe(0);
      reboot.close();
      await rm(join(root, "home", "changed"));
      await conn.refresh();
      await conn.disconnect(conn.revision());
      expect(conn.permit("chat")).toBeUndefined();
      expect(restored.models.size).toBe(0);
    } finally {
      restored.close();
    }
  } finally {
    first.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("does not promote incomplete CLI output", () => {
  const part = { sessionID: "s", messageID: "m", text: "draft" };
  const lines = ["step_start", "text"]
    .map((type) => JSON.stringify({ type, sessionID: "s", part }))
    .join("\n");
  expect(() => readReply(lines, "s")).toThrow();
});

const replyLine = (type: string, id: string, text = "", reason = "stop") =>
  JSON.stringify({
    sessionID: "s",
    type,
    part: {
      messageID: id,
      sessionID: "s",
      text,
      reason,
      tokens: { input: 8, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  });
it.each(["stop", "length"])("keeps completed usage and text before a continued %s", (reason) => {
  const first = reason === "length" ? "first " : "";
  const output = [
    replyLine("step_start", "one"),
    replyLine("text", "one", first),
    replyLine("step_finish", "one", "", reason),
    replyLine("step_start", "two"),
    replyLine("text", "two", "draft"),
    JSON.stringify({ type: "retry", sessionID: "s", messageID: "two", attempt: 1 }),
    replyLine("step_start", "three"),
    replyLine("text", "three", "answer"),
    replyLine("step_finish", "three"),
  ].join("\n");
  expect(readReply(output, "s")).toMatchObject({
    content: first + "answer",
    accounting: { usage: { inputTokens: 16, outputTokens: 2 } },
  });
});
it.each(["one", "two"])("only delivers the successful retry (%s)", (messageID) => {
  const output = [
    replyLine("step_start", "one"),
    replyLine("text", "one", "draft"),
    JSON.stringify({ type: "retry", sessionID: "s", messageID: "one", attempt: 1 }),
    ...(messageID === "two" ? [replyLine("step_start", messageID)] : []),
    replyLine("text", messageID, "answer"),
    replyLine("step_finish", messageID),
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
      submit: () => false,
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

    const first = await openChat(pilot);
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
    const next = await openChat(pilot, first.modelThreadId);
    malformed = true;
    await next.sendUserInput({
      text: "two",
      inputId: "second",
      openCodePermit: conn.permit("chat"),
    });
    const failure = await next.events[Symbol.asyncIterator]().next();
    expect(failure.value).toMatchObject({ type: "error" });
    await next.close();
    await expect(openChat(pilot, first.modelThreadId)).rejects.toThrow();
  } finally {
    pilot.close();
  }
});

it("clears failed login attempts and recovers a missing model on refresh", async () => {
  let saved = false,
    available = false;
  const pilot = createGeminiPilot({
    account: async () => (saved ? { id: "fixture", available } : undefined),
    login: async () => ({
      url: "https://accounts.google.com/example",
      exit: Promise.resolve(false),
      submit: () => false,
    }),
    logout: async () => {},
    run: unexpected,
  });
  try {
    await pilot.connection.start();
    await rs.waitFor(() => expect(pilot.connection.status().pending).toBe(false));
    saved = true;
    await pilot.restore();
    expect(pilot.models.size).toBe(0);
    available = true;
    await pilot.connection.refresh();
    expect(pilot.models.has(neon)).toBe(true);
  } finally {
    pilot.close();
  }
});

it("never revokes an unseen account and keeps uncertain logout recoverable", async () => {
  let id: string | undefined = "first",
    offline = false;
  const logout = rs.fn(async () => {
    if (offline) throw Error("logout failed");
    id = undefined;
  });
  const pilot = createGeminiPilot({
    logout,
    account: async () => {
      if (offline) throw Error("offline");
      return id ? { id, available: true } : undefined;
    },
    login: unexpected,
    run: unexpected,
  });
  try {
    const c = pilot.connection;
    await pilot.restore();
    const first = c.revision();
    offline = true;
    await expect(c.refresh()).rejects.toThrow();
    expect(pilot.models.size).toBe(0);
    offline = false;
    await c.refresh();
    expect(pilot.models.has(neon)).toBe(true);
    id = "second";
    await c.refresh();
    expect(pilot.models.size).toBe(0);
    await expect(c.disconnect(first)).rejects.toThrow();
    expect(logout).not.toHaveBeenCalled();
    offline = true;
    await expect(c.disconnect(c.revision())).rejects.toThrow();
    expect(c.status()).toMatchObject({ connected: true, cleanupOnly: true });
    expect(pilot.models.size).toBe(0);
    offline = false;
    await c.disconnect(c.revision());
    expect(c.status().connected).toBe(false);
    id = "third";
    await pilot.restore();
    expect(pilot.models.has(neon)).toBe(true);
    id = undefined;
    await c.refresh();
    expect(c.status().connected).toBe(false);
    expect(pilot.models.size).toBe(0);
  } finally {
    pilot.close();
  }
});

it.each([
  "stop",
  "replacement",
])("prevents dispatch during overlapping account checks: %s", async (mode) => {
  const first = { id: "first", available: true };
  let enteredProbe = false;
  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = rs.fn(unexpected);
  const pilot = createGeminiPilot({
    login: unexpected,
    logout: async () => {},
    async account(expected, signal) {
      if (!expected) return first;
      if (enteredProbe) return { id: "second", available: false, cleanupOnly: true };
      enteredProbe = true;
      if (mode === "stop") {
        signal?.addEventListener("abort", release, { once: true });
      }
      await resume;
      return first;
    },
    run,
  });
  await pilot.restore();
  const conn = pilot.connection;
  const open = (id: string) => {
    conn.admit(id, conn.revision());
    return openChat(pilot);
  };
  const a = await open("a");
  const b = await open("b");
  try {
    const sent = expect(
      a.sendUserInput({ text: "one", openCodePermit: conn.permit("a") }),
    ).rejects.toThrow();
    await rs.waitFor(() => expect(enteredProbe).toBe(true));
    if (mode === "stop") {
      await a.interrupt();
      await sent;
      await a.close();
      expect(pilot.models.has(neon)).toBe(true);
    } else {
      await expect(
        b.sendUserInput({ text: "two", openCodePermit: conn.permit("b") }),
      ).rejects.toThrow();
      release();
      await sent;
      expect(conn.status().cleanupOnly).toBe(true);
      expect(pilot.models.size).toBe(0);
      expect(conn.permit("a")).toBeUndefined();
    }
    expect(run).not.toHaveBeenCalled();
  } finally {
    release();
    pilot.close();
    await Promise.all([a.close(), b.close()]);
  }
});
