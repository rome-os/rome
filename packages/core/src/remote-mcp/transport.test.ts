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

it("bounds each notification even across split CRLF delimiters", async () => {
  const events = (parts: string[]) =>
    limitResponse(
      new Response(
        new ReadableStream({
          start(c) {
            for (const part of parts) c.enqueue(new TextEncoder().encode(part));
            c.close();
          },
        }),
      ),
      14,
      true,
    ).text();
  await expect(events(["data: a\r", "\n\r", "\ndata: b\n\n"])).resolves.toContain("data: b");
  await expect(events(["data: a\r", "\ndata: b\n\n"])).rejects.toThrow("event too large");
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
  const response = limitResponse(new Response(new ReadableStream()), 100, false, 10);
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

it("allows a quiet notification GET to resume with an event ID", async () => {
  rs.useFakeTimers();
  const cancel = rs.fn();
  const mock = rs.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new ReadableStream({ cancel }), {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  try {
    const result = await remoteFetch("https://tools.example/mcp", {
      method: "GET",
      headers: { accept: "text/event-stream", "last-event-id": "one" },
    });
    await rs.advanceTimersByTimeAsync(65000);
    expect(cancel).not.toHaveBeenCalled();
    await result.body?.cancel();
  } finally {
    mock.mockRestore();
    rs.useRealTimers();
  }
});
