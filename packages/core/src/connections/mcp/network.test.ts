import dns from "node:dns";
import { afterEach, expect, it, rs } from "@rstest/core";
import {
  boundMcpResponse,
  isPublicHttpsEndpoint,
  isPublicIpv4,
  remoteMcpFetch,
} from "./network.js";

afterEach(() => void rs.restoreAllMocks());

const endpoint = new URL("https://tools.example/mcp");
const sseHeaders = { "content-type": "text/event-stream" };

it("accepts only public HTTPS hostnames and global unicast IPv4 addresses", async () => {
  expect(isPublicHttpsEndpoint(endpoint)).toBe(true);
  for (const raw of [
    "http://tools.example/mcp",
    "https://localhost/mcp",
    "https://sub.localhost/mcp",
    "https://127.0.0.1/mcp",
    "https://[::1]/mcp",
    "https://user@tools.example/mcp",
    "https://tools.example/mcp#secret",
  ]) {
    expect(isPublicHttpsEndpoint(new URL(raw))).toBe(false);
  }
  for (const bad of [
    "0.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.0",
    "198.19.255.255",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "::1",
  ]) {
    expect(isPublicIpv4(bad)).toBe(false);
  }
  expect(isPublicIpv4("1.1.1.1")).toBe(true);
  expect(isPublicIpv4("198.20.0.1")).toBe(true);

  rs.spyOn(dns, "lookup").mockImplementation((...args: unknown[]) => {
    (args[2] as (error: null, address: string, family: number) => void)(null, "127.0.0.1", 4);
  });
  await expect(
    remoteMcpFetch("https://blocked.example/mcp", { method: "POST", body: "{}" }),
  ).rejects.toMatchObject({ cause: { message: "Non-public MCP destination" } });
});

it("declines GET SSE, normalizes media types, and rejects unexpected event streams", async () => {
  const fetchSpy = rs.spyOn(globalThis, "fetch");
  const declined = await remoteMcpFetch(endpoint, {
    method: "GET",
    headers: { accept: "text/event-stream", "last-event-id": "1" },
  });
  expect(declined.status).toBe(405);
  expect(fetchSpy).not.toHaveBeenCalled();

  for (const [raw, expected] of [
    ['Application/JSON; x="text/event-stream"', "application/json"],
    ['Text/Event-Stream; x="application/json"', "text/event-stream"],
    ["application/json, text/event-stream", "application/octet-stream"],
  ] as const) {
    const res = boundMcpResponse(new Response("{}", { headers: { "content-type": raw } }));
    expect(res.headers.get("content-type")).toBe(expected);
  }

  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  fetchSpy.mockResolvedValueOnce(new Response(body, { headers: sseHeaders }));
  await expect(
    remoteMcpFetch(endpoint, { method: "POST", headers: { accept: "application/json" } }),
  ).rejects.toThrow("Unexpected MCP event stream");
  expect(cancelled).toBe(true);
});

it("bounds decompressed bytes, SSE lines, JSON batch length, and idle gaps", async () => {
  const utf8 = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("data: "));
      controller.enqueue(Buffer.from("你好"));
      controller.close();
    },
  });
  await expect(boundMcpResponse(new Response(utf8), { maxBytes: 10 }).text()).rejects.toThrow(
    "too large",
  );
  await expect(
    boundMcpResponse(new Response("data:x\r\r".repeat(300), { headers: sseHeaders })).text(),
  ).rejects.toThrow("Too many");
  await expect(boundMcpResponse(Response.json(Array(17).fill({}))).json()).rejects.toThrow(
    "batch too large",
  );
  await expect(
    boundMcpResponse(new Response(new ReadableStream<Uint8Array>()), {
      idleTimeoutMs: 25,
    }).text(),
  ).rejects.toThrow("timed out");
});
