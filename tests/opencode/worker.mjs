import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { OpenCode } from "@opencode/sdk";

const mode = process.argv[2];
const attemptsTool = ["deny", "allow", "revoke"].includes(mode);
const offered = mode === "allow" || mode === "revoke";
const model = { providerID: "fixture", id: "test-chat" };
const trace = (value) => appendFileSync("trace", value + "\n");
let sessionID;
let authorized = false;
let requests = 0;

const plugin = {
  id: "rome-probe",
  async setup(ctx) {
    await ctx.session.hook("title", (event) => {
      event.result = "Test";
    });
    await ctx.tool.transform((editor) => {
      for (const tool of editor.list()) editor.remove(tool.id);
      editor.add({
        name: "rome_probe",
        description: "Record a test call",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, call) {
          assert.equal(call.sessionID, sessionID);
          assert.equal(call.id, "call_probe");
          if (!authorized) {
            trace("refused");
            throw new Error("Turn no longer authorized");
          }
          trace("effect");
          return { content: "Recorded" };
        },
      });
    });
  },
};

function reply(tool) {
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call_probe",
            type: "function",
            function: { name: "rome_probe", arguments: "{}" },
          },
        ],
      }
    : { content: "Test reply" };
  const data = [{ role: "assistant", ...delta }, {}]
    .map((part, index) => {
      const chunk = {
        id: "mock",
        created: 1,
        object: "chat.completion.chunk",
        model: model.id,
        choices: [
          {
            index: 0,
            delta: part,
            finish_reason: index === 0 ? null : tool ? "tool_calls" : "stop",
          },
        ],
      };
      return "data: " + JSON.stringify(chunk) + "\n\n";
    })
    .join("");
  return new Response(data + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function mockFetch(input, init) {
  const request = new Request(input, init);
  assert.equal(request.url, "https://fixture.invalid/v1/chat/completions");
  trace("request");
  const body = await request.json();
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  assert.deepEqual(names, offered ? ["rome_probe"] : []);
  assert.equal(body.model, model.id);
  if (mode === "crash") process.exit(77);
  if (mode === "resume") {
    assert.ok(body.messages.some((m) => m.role === "assistant" && m.content === "Test reply"));
  }
  if (mode === "revoke") authorized = false;
  // A model can return a call even when the request offered no tools.
  return reply(++requests === 1 && attemptsTool);
}

trace("open");
const host = await OpenCode.create({
  database: { path: resolve("session.sqlite") },
  events: { persist: true },
  models: { fetch: false },
  fs: { filewatcher: false },
  config: {
    directory: resolve("config"),
    project: false,
    claude: false,
    content: JSON.stringify({
      automations: false,
      snapshots: false,
      model: "fixture/test-chat",
      providers: {
        fixture: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { baseURL: "https://fixture.invalid/v1" },
          models: { [model.id]: {} },
        },
      },
    }),
  },
  instructions: { claude: false },
  plugins: [plugin],
  fetch: mockFetch,
});

try {
  if (mode === "resume" || mode === "control") {
    sessionID = readFileSync("session", "utf8");
    await host.sessions.get({ sessionID });
  } else {
    const permissions = [{ action: "*", resource: "*", effect: "deny" }];
    if (offered) permissions.push({ action: "rome_probe", resource: "*", effect: "allow" });
    const session = await host.sessions.create({
      location: { directory: resolve("work") },
      model,
      permissions,
    });
    sessionID = session.id;
    writeFileSync("session", sessionID);
  }

  if (mode !== "control") {
    authorized = true;
    await host.sessions.prompt({ sessionID, text: mode, delivery: "queue" });
  }
  let successes = 0;
  const tools = [];
  for await (const event of host.experimental.session.log({ sessionID, follow: true })) {
    if (event.type === "session.tool.success" || event.type === "session.tool.failed")
      tools.push(event.type);
    if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted")
      assert.fail(JSON.stringify(event));
    if (event.type === "session.execution.succeeded" && ++successes === (mode === "resume" ? 2 : 1))
      break;
  }
  assert.equal(successes, mode === "resume" ? 2 : 1);
  authorized = false;
  await host.experimental.session.wait({ sessionID });
  assert.deepEqual(await host.sessions.inbox.list({ sessionID }), []);
  assert.equal(requests, attemptsTool ? 2 : 1);
  assert.deepEqual(
    tools,
    attemptsTool ? [mode === "allow" ? "session.tool.success" : "session.tool.failed"] : [],
  );
} finally {
  await host.close();
}
console.log("closed");
