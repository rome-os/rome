import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createSocketServer, type Socket } from "node:net";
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

/** What a server does with the first bytes it gets, which over TLS are the
 *  handshake's and over HTTP the request's. */
const FIRST_BYTES: Record<string, (socket: Socket) => void> = {
  "closes the connection": (socket) => socket.end(),
  "resets the connection": (socket) => socket.resetAndDestroy(),
  "gives no answer": () => {},
  "refuses with a TLS alert": (socket) => socket.end(Buffer.from([21, 3, 3, 0, 2, 2, 80])),
};
it.each(
  Object.keys(FIRST_BYTES).flatMap((what): [string, string, string][] => [
    [what, "https:", "NotSent"],
    // The request went out, so what cut the connection may have come after it ran.
    [what, "http:", "NoAnswer"],
  ]),
)("a server that %s at its first bytes, over %s, is %s", async (what, protocol, tag) => {
  const sockets: Socket[] = [];
  const cutting = createSocketServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", () => FIRST_BYTES[what](socket));
  });
  await new Promise<void>((resolve) => cutting.listen(0, "127.0.0.1", resolve));
  url = new URL(`${protocol}//127.0.0.1:${(cutting.address() as AddressInfo).port}/`);
  expect((await outcome({ path: "/", method: "POST", body: {} }, 500))._tag).toBe(tag);
  for (const socket of sockets) socket.destroy();
  cutting.close();
});

it("tells calls that run at once apart", async () => {
  const dead = new URL("https://127.0.0.1:1/");
  dead.port = String((server.address() as AddressInfo).port);
  const call: HttpCall = { path: "/", method: "POST", body: {} };
  const tagOf = (to: URL) =>
    Effect.runPromise(Effect.flip(exchange(to, call, { defaults: {}, timeoutMs: 300 }))).then(
      ({ _tag }) => _tag,
    );
  expect(await Promise.all([tagOf(url), tagOf(dead), tagOf(url)])).toEqual([
    "NoAnswer",
    "NotSent",
    "NoAnswer",
  ]);
});

it.each(["1", "999"])("a caller's Content-Length of %s is counted again", async (length) => {
  const body = { title: "你好" };
  let got = "";
  server.removeAllListeners("request");
  server.on("request", (request, response) => {
    request.on("data", (chunk) => (got += chunk));
    request.on("end", () => response.end());
  });
  const headers = { "Content-Length": length };
  await Effect.runPromise(send({ path: "/", method: "POST", body, headers }));
  expect(JSON.parse(got)).toEqual(body);
});

it("a request whose redirect leads nowhere may have run", async () => {
  const gone = createSocketServer();
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  const { port } = gone.address() as AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  server.removeAllListeners("request");
  server.on("request", (_request, response) =>
    response.writeHead(307, { Location: `http://127.0.0.1:${port}/` }).end(),
  );
  expect((await outcome({ path: "/", method: "POST", body: {} }))._tag).toBe("NoAnswer");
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
