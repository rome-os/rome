import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createSocketServer } from "node:net";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { exchange, type HttpCall, neverSent } from "./http-call.js";

let server: Server;
let url: URL;
let received: string[];
let closed: Promise<void>;

beforeEach(async () => {
  received = [];
  let end = () => {};
  closed = new Promise((resolve) => {
    end = resolve;
  });
  // Takes each request and never answers it.
  server = createServer((request, response) => {
    received.push(request.method!);
    response.on("close", end);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

const send = (call: HttpCall, timeoutMs = 5_000) =>
  exchange(url, call, { defaults: {}, timeoutMs });
const outcome = (call: HttpCall, timeoutMs?: number) =>
  Effect.runPromise(Effect.flip(send(call, timeoutMs)));

it.each<Record<string, string>>([
  { Expect: "100-continue" },
  { "Transfer-Encoding": "chunked" },
  { "bad name": "x" },
  { "Content-Length": "999" },
])("a header fetch refuses was never sent: %o", async (headers) => {
  const error = await outcome({ path: "/", method: "POST", body: {}, headers });
  expect(error).toMatchObject({ _tag: "NotSent", cause: expect.any(Error) });
  expect(received).toEqual([]);
});

it("a server that does not speak TLS never got the request", async () => {
  url.protocol = "https:";
  expect(await outcome({ path: "/", method: "POST", body: {} })).toMatchObject({ _tag: "NotSent" });
  expect(received).toEqual([]);
});

it.each([
  ["https:", "NotSent"],
  // The request went out, so what cut the connection may have come after it ran.
  ["http:", "NoAnswer"],
])("a connection the server closes at its first bytes, over %s, is %s", async (protocol, tag) => {
  const closing = createSocketServer((socket) => socket.once("data", () => socket.end()));
  await new Promise<void>((resolve) => closing.listen(0, "127.0.0.1", resolve));
  url = new URL(`${protocol}//127.0.0.1:${(closing.address() as AddressInfo).port}/`);
  expect((await outcome({ path: "/", method: "POST", body: {} }))._tag).toBe(tag);
  closing.close();
});

it("a service that took the request and gave no answer may have run it", async () => {
  const error = await outcome({ path: "/", method: "POST", body: {} }, 200);
  expect(error._tag).toBe("NoAnswer");
  expect(received).toEqual(["POST"]);
});

it("an interrupt ends a read, and lets a sent write finish", async () => {
  const interrupted = async (method: "GET" | "POST") => {
    const fiber = Effect.runFork(send({ path: "/", method }));
    while (!received.includes(method)) await new Promise((resolve) => setTimeout(resolve, 5));
    await Effect.runPromise(Fiber.interrupt(fiber));
  };
  const cut = () =>
    Promise.race([
      closed.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200)),
    ]);
  await interrupted("POST");
  expect(await cut()).toBe(false);
  await interrupted("GET");
  expect(await cut()).toBe(true);
});

it("finds the code on the error or on what caused it", () => {
  const refused = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
  expect(neverSent(refused)).toContain("ECONNREFUSED");
  expect(neverSent(new TypeError("fetch failed", { cause: refused }))).toContain("ECONNREFUSED");
  expect(neverSent(Object.assign(new Error("cut"), { code: "ECONNRESET" }))).toBeNull();
});
