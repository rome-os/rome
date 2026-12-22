import { describe, expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { whatsappRuntime } from "./run.js";
import { readWaWebVersion } from "./socket.js";

/** The version read from WhatsApp Web's service worker answering `answer`. */
function versionFrom(answer: Effect.Effect<Response>) {
  const web = HttpClient.make((request) =>
    Effect.map(answer, (response) => HttpClientResponse.fromWeb(request, response)),
  );
  return readWaWebVersion.pipe(Effect.provideService(HttpClient.HttpClient, web));
}

describe("readWaWebVersion", () => {
  it.each([
    [
      "names the revision WhatsApp Web runs",
      '{\\"client_revision\\":1023456}',
      200,
      [2, 3000, 1023456],
    ],
    ["answers null when the page names no revision", "nothing here", 200, null],
    ["answers null when WhatsApp refuses", '"client_revision":1', 503, null],
  ])("%s", async (_name, body, status, version) => {
    const read = versionFrom(Effect.sync(() => new Response(body, { status })));
    expect(await whatsappRuntime.runPromise(read)).toEqual(version);
  });

  it("answers null when WhatsApp does not answer in 5 seconds", async () => {
    const read = Effect.gen(function* () {
      const reading = yield* Effect.forkChild(versionFrom(Effect.never), {
        startImmediately: true,
      });
      yield* TestClock.adjust("5 seconds");
      return yield* Fiber.join(reading);
    }).pipe(Effect.provide(TestClock.layer()));
    expect(await whatsappRuntime.runPromise(read)).toBeNull();
  });

  it("sends WhatsApp no trace headers", async () => {
    let sent: string[] = [];
    const web = HttpClient.make((request) => {
      sent = Object.keys(request.headers);
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("")));
    });
    await whatsappRuntime.runPromise(
      readWaWebVersion.pipe(Effect.provideService(HttpClient.HttpClient, web)),
    );
    expect(sent.sort()).toEqual(["sec-fetch-site", "user-agent"]);
  });
});
