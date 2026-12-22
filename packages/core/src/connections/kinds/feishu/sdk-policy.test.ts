import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { createLarkChannel } from "./feishu.js";

// The Lark SDK filters group messages before Rome's adapter sees them. This
// runs the real SDK's filter as Rome configures it.

/** The SDK's own verdict on a group message, from the channel Rome builds. */
function sdkAdmits(message: { mentionedBot: boolean; mentionAll?: boolean }): boolean {
  const channel = createLarkChannel({ appId: "cli_test", appSecret: "secret", domain: "feishu" });
  // The SDK keeps its filter inside the channel's safety pipeline.
  const { policy } = (
    channel as unknown as {
      safety: { policy: { evaluate(m: Record<string, unknown>): { allowed: boolean } } };
    }
  ).safety;
  return policy.evaluate({ chatType: "group", chatId: "oc_1", mentionAll: false, ...message })
    .allowed;
}

describe("the Feishu SDK channel", () => {
  it("hands over a group message that does not mention the bot", () => {
    expect(sdkAdmits({ mentionedBot: false })).toBe(true);
  });

  it("hands over a group message that mentions everyone", () => {
    expect(sdkAdmits({ mentionedBot: false, mentionAll: true })).toBe(true);
  });
});

describe("a Feishu request that is never fully answered", () => {
  const TOKEN = JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 });
  const isTokenRequest = (request: IncomingMessage) =>
    request.url?.includes("tenant_access_token") ?? false;
  let feishu: Server | undefined;

  afterEach(() => {
    rs.restoreAllMocks();
    feishu?.closeAllConnections();
    feishu?.close();
  });

  /** Sends a message through the real SDK to a server that runs `answer`, with
   *  the time limit cut short. Answers how the send failed and what was asked. */
  async function sendTo(answer: (request: IncomingMessage, response: ServerResponse) => void) {
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(isTokenRequest(request) ? "token" : "message");
      answer(request, response);
    });
    feishu = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limits = rs.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(200));
    // The SDK keeps a token per app for the whole process, so each send is a new app's.
    const appId = `cli_${port}`;
    const channel = createLarkChannel({ appId, appSecret: "s3cret", domain: "feishu" });
    const http = channel.rawClient.httpInstance as unknown as {
      interceptors: { request: { use(on: (config: { url: string }) => unknown): void } };
    };
    http.interceptors.request.use((config) => ({
      ...config,
      url: config.url.replace("https://open.feishu.cn", `http://127.0.0.1:${port}`),
      proxy: false,
    }));

    const failure = await channel.send("oc_1", { markdown: "hi" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    return { failure, asked, limits: limits.mock.calls.flat() };
  }

  it("fails the send after 15 seconds, and asks once", async () => {
    const { failure, asked, limits } = await sendTo((request, response) => {
      if (isTokenRequest(request))
        response.setHeader("content-type", "application/json").end(TOKEN);
    });

    expect(failure).toMatchObject({ code: "send_timeout" });
    expect(asked).toEqual(["token", "message"]);
    expect(limits).toEqual([15_000, 15_000]);
  });

  it("asks once when the answer stops partway", async () => {
    const { failure, asked } = await sendTo((request, response) => {
      response.setHeader("content-type", "application/json");
      if (isTokenRequest(request)) response.end(TOKEN);
      else response.write('{"code":');
    });

    expect(failure).toMatchObject({ code: "send_timeout" });
    expect(asked).toEqual(["token", "message"]);
  });

  it.each([
    { ends: "gets no answer", logged: "Feishu request timeout", answer: () => {} },
    {
      ends: "loses its connection",
      logged: "socket hang up",
      answer: (request: IncomingMessage) => request.socket.destroy(),
    },
  ])("keeps the app secret out of the log when a token request $ends", async (failing) => {
    const printed = rs.spyOn(console, "log").mockImplementation(() => {});

    const { failure } = await sendTo(failing.answer);

    expect(failure).toBeDefined();
    const output = inspect(printed.mock.calls, { depth: null });
    expect(output).toContain(failing.logged);
    expect(output).not.toContain("s3cret");
  });
});
