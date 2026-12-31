import { context, propagation, trace } from "@opentelemetry/api";
import { isTracingSuppressed } from "@opentelemetry/core";
import { node } from "@opentelemetry/sdk-node";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect, Fiber, Result } from "effect";
import { CredentialRejected } from "../errors.js";
import { NoAnswer, type ServiceClient } from "../service-adapter.js";
import { keyCredential } from "./credential.js";
import { remoteMcp } from "./adapter.js";
import { type StandInMcpServer, standInMcpServer } from "./stand-in-server.js";
import { heldAccount } from "../test-fixtures.js";

let server: StandInMcpServer;
let client: ServiceClient;
const open = (key?: string) =>
  remoteMcp({ requestAccess: () => Effect.die("not used") }).createClient(
    heldAccount(keyCredential(key), {
      address: `${server.address}?key=secret`,
      tools: server.tools,
    }),
  );

beforeEach(async () => {
  server = await standInMcpServer();
  client = open();
});
afterEach(async () => {
  await Effect.runPromise(client.close);
  await server.close();
});

const call = (name = "write", args = {}) =>
  Effect.runPromise(Effect.result(client.callTool(name, args)));
const resultOf = async (answer: ReturnType<typeof call>) => Result.getOrThrow(await answer);
const failureOf = async (answer: ReturnType<typeof call>) => {
  const result = await answer;
  return Result.isFailure(result) ? result.failure : undefined;
};
const errorText = (text: unknown) => ({ isError: true, content: [{ type: "text", text }] });
const opened = () => server.requests.filter(({ method }) => method === "initialize").length;

/** Holds each `tools/call` until it is let go. */
function hold() {
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  server.run = async () => {
    await held;
    return { content: [{ type: "text", text: "late" }] };
  };
  return release;
}

describe("a call", () => {
  it("gives the arguments and the answer as they are", async () => {
    const answer = { content: [], structuredContent: { found: 1 }, isError: true };
    server.run = () => answer;
    expect(await resultOf(call("search", { q: "x" }))).toEqual(answer);
    expect(server.calls()[0].params).toMatchObject({ name: "search", arguments: { q: "x" } });
  });

  it("gives a result that breaks the tool's own output schema", async () => {
    server.tools[1].outputSchema = { type: "object", required: ["id"] };
    await Effect.runPromise(client.listTools!());
    expect(await resultOf(call())).toMatchObject({ content: [{ text: "write ran" }] });
  });

  it("opens the server once for all calls", async () => {
    await Promise.all([call(), call(), call()]);
    await call();
    expect(opened()).toBe(1);
  });

  it.each([200, 400, 500])("ends in a JSON-RPC error's message, at HTTP %d", async (status) => {
    server.instead = ({ method, id }) =>
      method === "tools/call"
        ? { status, body: { jsonrpc: "2.0", id, error: { code: -32602, message: "bad q" } } }
        : undefined;
    expect(await resultOf(call())).toMatchObject(errorText("bad q"));
  });

  it("leaves no trace, which would hold the whole address", async () => {
    new node.NodeTracerProvider().register();
    const suppressed: boolean[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (...request) => {
      suppressed.push(isTracingSuppressed(context.active()));
      return real(...request);
    };
    try {
      await call();
    } finally {
      globalThis.fetch = real;
      context.disable();
      trace.disable();
      propagation.disable();
    }
    expect(suppressed.length).toBeGreaterThan(1);
    expect(new Set(suppressed)).toEqual(new Set([true]));
  });

  it("is refused with a 401", async () => {
    server.instead = ({ method }) => (method === "tools/call" ? { status: 401 } : undefined);
    expect(await failureOf(call())).toBeInstanceOf(CredentialRejected);
  });

  it("names the scope it lacks", async () => {
    server.instead = ({ method }) =>
      method === "tools/call"
        ? {
            status: 403,
            headers: {
              "www-authenticate": 'Bearer error="insufficient_scope", scope="files:write"',
            },
          }
        : undefined;
    expect(await resultOf(call())).toMatchObject(
      errorText(expect.stringMatching(/files:write.*did not run.*Reconnect/)),
    );
  });

  it("opens again when the server forgot the session, and runs once", async () => {
    await call();
    server.forgetSessions();
    expect(await resultOf(call())).toMatchObject({ content: [{ text: "write ran" }] });
    expect(opened()).toBe(2);
  });

  it("did not run when the server forgets each session at once", async () => {
    server.instead = ({ method }) => (method === "tools/call" ? { status: 404 } : undefined);
    expect(await resultOf(call())).toMatchObject(errorText(expect.stringContaining("did not run")));
  });

  it("opens again after an HTTP error that carries an answer", async () => {
    server.instead = ({ method }) =>
      method === "tools/call"
        ? {
            status: 400,
            body: {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32000, message: "No valid session" },
            },
          }
        : undefined;
    expect(await resultOf(call())).toMatchObject(errorText("No valid session"));
    server.instead = () => undefined;
    await call();
    expect(opened()).toBe(2);
  });

  it.each([
    "before",
    "after",
  ])("did not run when the server goes down %s it opened", async (when) => {
    if (when === "after") await call();
    await server.close();
    // The client must see its idle connection end, or a call could go out on it.
    await new Promise((done) => setTimeout(done, 50));
    expect(await resultOf(call())).toMatchObject(
      errorText(expect.stringContaining("could not be reached, so the tool did not run")),
    );
    server = await standInMcpServer();
  });

  it("did not run when the server fails to open", async () => {
    server.instead = () => ({ status: 500, body: "down" });
    expect(await resultOf(call())).toMatchObject(
      errorText(expect.stringMatching(/did not run: it answered HTTP 500$/)),
    );
  });

  it("has no answer after an outage, and the next call opens again", async () => {
    server.instead = ({ method }) =>
      method === "tools/call" ? { status: 502, body: "down" } : undefined;
    const failure = await failureOf(call());
    expect(failure).toBeInstanceOf(NoAnswer);
    expect(String((failure as NoAnswer).cause)).not.toContain("secret");
    server.instead = () => undefined;
    expect(await resultOf(call())).toMatchObject({ content: [{ text: "write ran" }] });
    expect(opened()).toBe(2);
    expect(server.calls()).toHaveLength(2);
    await expect.poll(() => server.listeners).toBe(1);
  });
});

describe("a caller that stops waiting", () => {
  const stopped = async (tool: string) => {
    const fiber = Effect.runFork(client.callTool(tool, {}));
    await expect.poll(() => server.calls().length).toBe(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    return server.calls()[0];
  };

  it("ends a read at the server", async () => {
    const release = hold();
    await stopped("search");
    await expect.poll(() => server.requests.at(-1)?.method).toBe("notifications/cancelled");
    release();
  });

  it("leaves no connection when it stops at once", async () => {
    await call();
    await expect.poll(() => server.listeners).toBe(1);
    await Effect.runPromise(Fiber.interrupt(Effect.runFork(client.callTool("search", {}))));
    await Effect.runPromise(client.close);
    await expect.poll(() => server.listeners).toBe(0);
  });

  it("leaves a write to finish, also when the client closes", async () => {
    const release = hold();
    const { gone } = await stopped("write");
    await Effect.runPromise(client.close);
    await new Promise((done) => setTimeout(done, 50));
    expect(gone.aborted).toBe(false);
    release();
  });
});

describe("a closed client", () => {
  it("leaves no connection to the server", async () => {
    await call();
    await expect.poll(() => server.listeners).toBe(1);
    await Effect.runPromise(client.close);
    await expect.poll(() => server.listeners).toBe(0);
  });

  it("ends a read, lets a write finish and sends nothing more", async () => {
    const release = hold();
    const [read, write] = [call("search"), call("write")];
    await expect.poll(() => server.calls().length).toBe(2);
    await Effect.runPromise(client.close);
    expect(await failureOf(read)).toBeInstanceOf(NoAnswer);
    release();
    expect(await resultOf(write)).toMatchObject({ content: [{ text: "late" }] });
    await expect.poll(() => server.listeners).toBe(0);
    expect(await resultOf(call())).toMatchObject({ isError: true });
    expect(server.calls()).toHaveLength(2);
  });

  it("does not send a call that was still opening the server", async () => {
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    server.instead = async () => void (await held);
    const write = call("write");
    await expect.poll(() => server.requests.length).toBe(1);
    await Effect.runPromise(client.close);
    release();
    expect(await resultOf(write)).toMatchObject({ isError: true });
    expect(server.calls()).toEqual([]);
    await expect.poll(() => server.listeners).toBe(0);
  });
});

describe("the list of tools", () => {
  it("is what the server has now", async () => {
    const names = async () =>
      (await Effect.runPromise(client.listTools!())).map(({ name }) => name);
    expect(await names()).toEqual(["search", "write"]);
    server.tools = [{ name: "find", inputSchema: { type: "object" } }];
    expect(await names()).toEqual(["find"]);
  });

  it("is refused with a 401", async () => {
    server.instead = () => ({ status: 401 });
    const listed = await Effect.runPromise(Effect.result(client.listTools!()));
    expect(Result.isFailure(listed) && listed.failure).toBeInstanceOf(CredentialRejected);
  });
});
