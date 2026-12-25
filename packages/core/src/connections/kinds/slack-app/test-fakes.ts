// Fakes of the Worker and Rome Cloud for tests of the Slack app connection.

import { Effect, Scope } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import type { SlackAppCloud, SlackAppWorkspace } from "./rome-cloud.js";
import { runSlackEffect } from "./run.js";

/** Runs `test` on a test clock, which only `TestClock.adjust` moves. */
export function onTestClock<A, E>(test: Effect.Effect<A, E>): Promise<A> {
  return runSlackEffect(test.pipe(Effect.provide(TestClock.layer())));
}

/** A test clock for fibers the test does not run itself, such as a
 *  connection's: the test moves it with `run(clock.adjust(ms))`. */
export function testClock(): TestClock.TestClock {
  return Effect.runSync(TestClock.make().pipe(Scope.provide(Scope.makeUnsafe())));
}

/** The Worker answering each request with `answer`. */
export function fakeWorker(
  answer: (request: HttpClientRequest.HttpClientRequest) => Response | Effect.Effect<Response>,
): HttpClient.HttpClient {
  return HttpClient.make((request) => {
    const answered = answer(request);
    return Effect.map(Effect.isEffect(answered) ? answered : Effect.succeed(answered), (response) =>
      HttpClientResponse.fromWeb(request, response),
    );
  });
}

/** The JSON body of `request`. */
export function bodyOf(request: HttpClientRequest.HttpClientRequest): unknown {
  return request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : undefined;
}

/** Rome Cloud holding `held` for this Rome; any other call is a test bug. */
export function fakeSlackCloud(
  held: SlackAppWorkspace[] | SlackAppCloud["workspaces"],
  overrides: Partial<SlackAppCloud> = {},
): SlackAppCloud {
  const unused = () => Effect.die(new Error("not asked in this test"));
  return {
    connect: unused,
    disconnect: unused,
    release: unused,
    workspaces: typeof held === "function" ? held : () => Effect.succeed(held),
    installUrl: unused,
    accountLinkUrl: unused,
    ...overrides,
  };
}
