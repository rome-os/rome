import { it, expect } from "@rstest/core";
import { limitResponse, publicEndpoint } from "./transport.js";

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
