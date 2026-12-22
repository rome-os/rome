import { describe, expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { lineApi } from "./api.js";

const CREDENTIALS = { channelId: "123", channelSecret: "s" };

/** LINE answering each request with `answer`, recording what Rome asked. */
function fakeLine(
  answer: (url: string) => Response | Effect.Effect<Response> = (url) =>
    url.endsWith("/oauth2/v3/token")
      ? new Response(JSON.stringify({ access_token: "t", expires_in: 900 }))
      : new Response(JSON.stringify({ userId: "Ubot", basicId: "@rome", displayName: "Rome" })),
) {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const http = HttpClient.make((request) => {
    requests.push(request);
    const answered = answer(request.url);
    return Effect.map(Effect.isEffect(answered) ? answered : Effect.succeed(answered), (response) =>
      HttpClientResponse.fromWeb(request, response),
    );
  });
  return { http, requests };
}

/** Minted tokens numbered t1, t2, … so a test sees which one a call used. */
function mintingLine() {
  let tokens = 0;
  return fakeLine((url) => {
    if (!url.endsWith("/oauth2/v3/token")) return new Response("{}");
    tokens++;
    return new Response(JSON.stringify({ access_token: `t${tokens}`, expires_in: 900 }));
  });
}

function onTestClock<A, E>(test: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(test.pipe(Effect.provide(TestClock.layer())));
}

describe("LINE API", () => {
  it("mints a token from the id and secret, and reuses it until it is near its end", () =>
    onTestClock(
      Effect.gen(function* () {
        const { http, requests } = mintingLine();
        const api = lineApi(CREDENTIALS, { http });
        yield* api.botInfo();
        yield* api.botInfo();
        yield* TestClock.adjust(850_000);
        yield* api.botInfo();
        const minted = requests.filter((request) => request.url.endsWith("/oauth2/v3/token"));
        expect(minted).toHaveLength(2);
        const body = minted[0]?.body;
        expect(body?._tag === "Uint8Array" && new TextDecoder().decode(body.body)).toBe(
          "grant_type=client_credentials&client_id=123&client_secret=s",
        );
        const auth = requests
          .filter((request) => request.url.endsWith("/v2/bot/info"))
          .map((request) => request.headers.authorization);
        expect(auth).toEqual(["Bearer t1", "Bearer t1", "Bearer t2"]);
      }),
    ));

  it("calls LINE at its own hosts, or a fake LINE at the one address it is given", async () => {
    const { http, requests } = fakeLine();
    const line = lineApi(CREDENTIALS, { http });
    await Effect.runPromise(line.botInfo());
    await Effect.runPromise(line.content("m1"));
    await Effect.runPromise(
      lineApi(CREDENTIALS, { http, apiUrl: "https://api.line.me/" }).botInfo(),
    );
    const fake = lineApi(CREDENTIALS, { http, apiUrl: "http://fake-line:4000/" });
    await Effect.runPromise(fake.botInfo());
    await Effect.runPromise(fake.content("m1"));
    expect(requests.map((request) => new URL(request.url).origin)).toEqual([
      "https://api.line.me", // token
      "https://api.line.me", // bot info
      "https://api-data.line.me", // a file someone sent
      "https://api.line.me", // token, LINE named with a trailing slash
      "https://api.line.me", // bot info
      "http://fake-line:4000", // token
      "http://fake-line:4000", // bot info
      "http://fake-line:4000", // a file someone sent
    ]);
    expect(requests.at(-1)?.url).toBe("http://fake-line:4000/v2/bot/message/m1/content");
  });

  it("gives up on a call LINE does not answer within its time limit", () =>
    onTestClock(
      Effect.gen(function* () {
        const { http } = fakeLine(() => Effect.never);
        const call = yield* Effect.forkChild(Effect.flip(lineApi(CREDENTIALS, { http }).botInfo()));
        yield* TestClock.adjust(15_000);
        const error = yield* Fiber.join(call);
        expect(error._tag).toBe("LineUnreachable");
      }),
    ));

  it("reads an answer that is not JSON as LINE out of reach", async () => {
    const { http } = fakeLine((url) =>
      url.endsWith("/oauth2/v3/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 900 }))
        : new Response("<html>bad gateway</html>"),
    );
    const error = await Effect.runPromise(Effect.flip(lineApi(CREDENTIALS, { http }).botInfo()));
    expect(error._tag).toBe("LineUnreachable");
  });

  it("gives minting a token for a file a call's time, apart from the file's own", () =>
    onTestClock(
      Effect.gen(function* () {
        const { http } = fakeLine(() => Effect.never);
        const fetching = yield* Effect.forkChild(
          Effect.flip(lineApi(CREDENTIALS, { http }).content("m1")),
        );
        yield* TestClock.adjust(15_000);
        const error = yield* Fiber.join(fetching);
        expect(error._tag).toBe("LineUnreachable");
      }),
    ));

  it("reads a refused id and secret as a refused credential", async () => {
    const { http } = fakeLine(() => new Response('{"error":"invalid_client"}', { status: 400 }));
    const error = await Effect.runPromise(Effect.flip(lineApi(CREDENTIALS, { http }).botInfo()));
    expect(error._tag).toBe("LineCredentialRefused");
  });

  it("answers a push LINE already took under its retry key with what that push sent", async () => {
    const { http, requests } = fakeLine((url) =>
      url.endsWith("/oauth2/v3/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 900 }))
        : new Response(JSON.stringify({ sentMessages: [{ id: "500" }] }), { status: 409 }),
    );
    const api = lineApi(CREDENTIALS, { http });
    const sent = await Effect.runPromise(api.push("Uaiko", [{ type: "text", text: "hi" }], "key"));
    expect(sent).toEqual({ sentMessages: [{ id: "500" }] });
    expect(requests.at(-1)?.headers["x-line-retry-key"]).toBe("key");
  });

  it("refuses a file LINE is still preparing", async () => {
    const { http } = fakeLine((url) =>
      url.endsWith("/oauth2/v3/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 900 }))
        : new Response(null, { status: 202 }),
    );
    const error = await Effect.runPromise(
      Effect.flip(lineApi(CREDENTIALS, { http }).content("m1")),
    );
    expect(error).toMatchObject({ _tag: "LineRefused", status: 202 });
  });
});
