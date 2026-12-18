import { it, expect, rs } from "@rstest/core";
import { isPublicAddress, limitResponse, publicEndpoint, remoteFetch } from "./transport.js";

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

it("bounds chunked JSON and unterminated SSE before parsing", async () => {
  for (const type of ["application/json", "text/event-stream"]) {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: "));
        controller.enqueue(new TextEncoder().encode("你好"));
        controller.close();
      },
    });
    const response = limitResponse(new Response(stream, { headers: { "Content-Type": type } }), 10);
    await expect(response.text()).rejects.toThrow("MCP response too large");
  }
});

it("bounds cumulative bytes across separate events", async () => {
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < 3; i++) c.enqueue(new TextEncoder().encode("data: a\n\n"));
      c.close();
    },
  });
  await expect(limitResponse(new Response(stream), 14).text()).rejects.toThrow("too large");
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
  const mock = rs.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new ReadableStream({ cancel: cancelled }), {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  try {
    await expect(
      remoteFetch("https://issuer.example/token", {
        method: "POST",
        headers: { accept: "application/json" },
      }),
    ).rejects.toThrow("Unexpected MCP event stream");
    expect(cancelled).toHaveBeenCalled();
  } finally {
    mock.mockRestore();
  }
});

it("gives the SDK a single canonical stream type even with misleading parameters", async () => {
  const mock = rs.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("data: x\n\n", {
      headers: { "content-type": 'Text/Event-Stream; x="application/json"' },
    }),
  );
  try {
    const result = await remoteFetch("https://tools.example/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
    });
    expect(result.headers.get("content-type")).toBe("text/event-stream");
    await result.body?.cancel();
  } finally {
    mock.mockRestore();
  }
});

it("declines optional notification and replay GETs without opening sockets", async () => {
  const mock = rs.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
  try {
    for (const id of ["", "one"]) {
      const headers = new Headers({ accept: "text/event-stream" });
      if (id) headers.set("last-event-id", id);
      expect(
        (await remoteFetch("https://tools.example/mcp", { method: "GET", headers })).status,
      ).toBe(405);
    }
    expect(mock).not.toHaveBeenCalled();
  } finally {
    mock.mockRestore();
  }
});

it("checks the actual DNS result at socket creation", async () => {
  const dns = (await import("node:dns")).default;
  const lookup = rs.spyOn(dns, "lookup").mockImplementation((...args: unknown[]) => {
    const done = args[2] as (error: null, address: string, family: number) => void;
    done(null, "127.0.0.1", 4);
  });
  try {
    await expect(remoteFetch("https://blocked.example/mcp")).rejects.toMatchObject({
      cause: { message: "Private destination" },
    });
  } finally {
    lookup.mockRestore();
  }
});

it("normalizes JSON before the SDK selects its parser", () => {
  const response = limitResponse(
    new Response("{}", { headers: { "content-type": 'Application/JSON; x="text/event-stream"' } }),
  );
  expect(response.headers.get("content-type")).toBe("application/json");
});
