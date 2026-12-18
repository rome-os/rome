import { remoteClient, remoteTransport } from "./guard.js";
import { afterEach, it, expect, rs } from "@rstest/core";
import { isPublicAddress, limitResponse, publicEndpoint, remoteFetch } from "./transport.js";

afterEach(() => {
  rs.restoreAllMocks();
});
it("accepts only HTTPS hostnames without embedded credentials or fragments", () => {
  expect(publicEndpoint(new URL("https://tools.example/mcp"))).toBe(true);
  const bad = ["localhost", "127.1", "[::1]", "user@tools.example", "tools.example/#secret"];
  expect(publicEndpoint(new URL("http://example.org"))).toBe(false);
  for (const host of bad) expect(publicEndpoint(new URL("https://" + host))).toBe(false);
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
  const bad = ["198.18.0.0", "198.19.255.255", "169.254.169.254", "127.0.0.1", "10.1.1.1", "::1"];
  for (const address of bad) expect(isPublicAddress(address)).toBe(false);
  expect(isPublicAddress("1.1.1.1")).toBe(true);
});

it("rejects unsolicited SSE from JSON-only OAuth endpoints", async () => {
  const headers = { "content-type": "text/event-stream" };
  rs.spyOn(globalThis, "fetch").mockResolvedValue(new Response("x", { headers }));
  await expect(remoteFetch("https://issuer.example/token")).rejects.toThrow("Unexpected MCP");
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
  const transport = remoteTransport(new URL("https://blocked.example/mcp"));
  await expect(remoteClient().connect(transport)).rejects.toMatchObject({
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
it("caps batches and event lines before SDK validation", async () => {
  await expect(limitResponse(Response.json(Array(1000).fill({}))).json()).rejects.toThrow();
  const headers = { "content-type": "text/event-stream" };
  await expect(
    limitResponse(new Response("data:x\r\r".repeat(1000), { headers })).text(),
  ).rejects.toThrow();
});
