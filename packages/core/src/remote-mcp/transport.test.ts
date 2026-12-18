import { afterEach, it, expect, rs } from "@rstest/core";
import { isPublicAddress, limitResponse, publicEndpoint, remoteFetch } from "./transport.js";

afterEach(() => {
  rs.restoreAllMocks();
});
it("accepts only HTTPS hostnames without embedded credentials or fragments", () => {
  expect(publicEndpoint(new URL("https://tools.example/mcp"))).toBe(true);
  for (const url of [
    "http://tools.example",
    "https://localhost",
    "https://127.1",
    "https://[::1]",
    "https://user@tools.example",
    "https://tools.example/#secret",
  ]) {
    expect(publicEndpoint(new URL(url))).toBe(false);
  }
});

it("bounds decompressed bytes across chunks and events", async () => {
  for (const chunks of [
    ["data: ", "你好"],
    ["data: a\n\n", "data: b\n\n"],
  ]) {
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    await expect(limitResponse(new Response(stream), 10).text()).rejects.toThrow("too large");
  }
});

it("rejects non-public DNS answers including the full benchmark range", () => {
  for (const address of [
    "198.18.0.0",
    "198.19.255.255",
    "169.254.169.254",
    "127.0.0.1",
    "10.1.1.1",
    "::1",
  ])
    expect(isPublicAddress(address)).toBe(false);
  expect(isPublicAddress("1.1.1.1")).toBe(true);
});

it("cancels a stalled streamed call", async () => {
  const response = limitResponse(new Response(new ReadableStream()), 100, AbortSignal.timeout(10));
  await expect(response.text()).rejects.toThrow();
});

it("rejects unsolicited SSE from JSON-only OAuth endpoints", async () => {
  const cancelled = rs.fn();
  rs.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new ReadableStream({ cancel: cancelled }), {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  await expect(
    remoteFetch("https://issuer.example/token", {
      method: "POST",
      headers: { accept: "application/json" },
    }),
  ).rejects.toThrow("Unexpected MCP event stream");
  expect(cancelled).toHaveBeenCalled();
});

it("declines optional notification and replay GETs without opening sockets", async () => {
  const mock = rs.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  for (const id of ["", "one"]) {
    const headers = new Headers({ accept: "text/event-stream" });
    if (id) headers.set("last-event-id", id);
    expect(
      (await remoteFetch("https://tools.example/mcp", { method: "GET", headers })).status,
    ).toBe(405);
  }
  expect(mock).not.toHaveBeenCalled();
});

it("checks the actual DNS result at socket creation", async () => {
  const dns = (await import("node:dns")).default;
  rs.spyOn(dns, "lookup").mockImplementation((...args: unknown[]) => {
    const done = args[2] as (error: null, address: string, family: number) => void;
    done(null, "127.0.0.1", 4);
  });
  await expect(remoteFetch("https://blocked.example/mcp")).rejects.toMatchObject({
    cause: { message: "Private destination" },
  });
});

it("normalizes both SDK media types despite misleading parameters", () => {
  for (const [media, expected] of [
    ['Application/JSON; x="text/event-stream"', "application/json"],
    ['Text/Event-Stream; x="application/json"', "text/event-stream"],
  ] as const) {
    const response = limitResponse(new Response("{}", { headers: { "content-type": media } }));
    expect(response.headers.get("content-type")).toBe(expected);
  }
});
