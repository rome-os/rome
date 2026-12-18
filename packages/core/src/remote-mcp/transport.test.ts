import { remoteClient, remoteTransport } from "./guard.js";
import { afterEach, it, expect, rs } from "@rstest/core";
import { isPublicAddress, limitResponse, publicEndpoint, remoteFetch } from "./transport.js";

afterEach(() => void rs.restoreAllMocks());
it("accepts only HTTPS hostnames without embedded credentials or fragments", () => {
  expect(publicEndpoint(new URL("https://tools.example/mcp"))).toBe(true);
  const bad = ["localhost", "127.1", "[::1]", "user@tools.example", "tools.example/#secret"];
  expect(publicEndpoint(new URL("http://example.org"))).toBe(false);
  for (const host of bad) expect(publicEndpoint(new URL("https://" + host))).toBe(false);
});

it("counts decompressed bytes across chunks", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(Buffer.from("data: "));
      c.enqueue(Buffer.from("你好"));
      c.close();
    },
  });
  await expect(limitResponse(new Response(stream), 10).text()).rejects.toThrow("too large");
});
it("rejects non-public DNS answers including the full benchmark range", () => {
  const bad = ["198.18.0.0", "198.19.255.255", "169.254.169.254", "127.0.0.1", "10.1.1.1", "::1"];
  for (const address of bad) expect(isPublicAddress(address)).toBe(false);
  expect(isPublicAddress("1.1.1.1")).toBe(true);
});

it("declines notification and replay streams", async () => {
  const mock = rs.spyOn(globalThis, "fetch");
  const headers = { accept: "text/event-stream", "last-event-id": "one" };
  const r = await remoteFetch("https://tools.example/mcp", { method: "GET", headers });
  expect(r.status).toBe(405);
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
