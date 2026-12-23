import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import { Effect } from "effect";
import { CredentialRejected } from "../../errors.js";
import { openFeishu } from "./test-fakes.js";
import { addressOf, createFeishuRequest } from "./transport.js";

const call = ["document.read", { documentId: "DocumentA" }] as const;
const material = {
  appId: "cli_cold_fixture",
  appSecret: "synthetic-only",
  domain: "feishu" as const,
};

afterEach(() => {
  rs.restoreAllMocks();
});

async function fixture(handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind");
  const original = defaultHttpInstance.create.bind(defaultHttpInstance);
  const requests: Array<{
    path: string;
    timeout: number | undefined;
    bounded: boolean;
    cancellable: boolean;
  }> = [];
  const redirect: Parameters<typeof defaultHttpInstance.interceptors.request.use>[0] = (input) => {
    const path = new URL(input.url!).pathname;
    requests.push({
      path,
      timeout: input.timeout,
      bounded: input.maxContentLength === 256 * 1024,
      cancellable: !!input.signal,
    });
    input.url = `http://127.0.0.1:${address.port}${path}`;
    input.proxy = false;
    return input;
  };
  const direct = defaultHttpInstance.interceptors.request.use(redirect);
  rs.spyOn(defaultHttpInstance, "create").mockImplementation((config) => {
    const http = original(config);
    http.interceptors.request.use(redirect);
    return http;
  });
  return {
    requests,
    async close() {
      defaultHttpInstance.interceptors.request.eject(direct);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function json(response: ServerResponse, value: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

describe("Feishu document reads with the real SDK and loopback HTTP", () => {
  for (const code of [10003, 10014]) {
    for (const status of [200, 400]) {
      it(`classifies token credential code ${code} with HTTP ${status} without exposing provider text`, async () => {
        const h = await fixture((_request, response) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify({ code, msg: "SYNTHETIC_PRIVATE_PROVIDER_ERROR" }));
        });
        const actor = openFeishu({
          ...material,
          appId: `cli_rejected_${code}_${status}`,
        });
        try {
          await expect(actor.invoke(...call)).rejects.toEqual(
            new CredentialRejected({ grant: "app" }),
          );
          expect(h.requests).toHaveLength(1);
        } finally {
          actor.close();
          await h.close();
        }
      });
    }
  }

  it("bounds both a cold token POST and the document GET and isolates cache across open accounts", async () => {
    let tokens = 0;
    const h = await fixture((request, response) => {
      if (request.url?.includes("tenant_access_token")) {
        tokens++;
        json(response, { code: 0, expire: 7200, tenant_access_token: "t-synthetic-fixture" });
      } else json(response, { code: 0, data: { content: "synthetic document" } });
    });
    const first = openFeishu(material);
    const replacement = openFeishu({
      ...material,
      appSecret: "synthetic-replacement",
    });
    try {
      await first.invoke(...call);
      await first.invoke(...call);
      await replacement.invoke(...call);
      expect(tokens).toBe(2);
      expect(h.requests).toHaveLength(5);
      for (const request of h.requests) {
        expect(request).toMatchObject({ timeout: 15000, bounded: true, cancellable: true });
        expect(request.path).toMatch(
          /^\/open-apis\/(auth\/v3\/tenant_access_token\/internal|docx\/v1\/documents\/DocumentA\/raw_content)$/,
        );
      }
    } finally {
      first.close();
      replacement.close();
      await h.close();
    }
  });

  it("closing the account physically closes a cold-token socket instead of only rejecting the read", async () => {
    let started!: () => void;
    let closed!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const h = await fixture((_request, response) => {
      response.on("close", closed);
      started();
    });
    const actor = openFeishu({ ...material, appId: "cli_stop_fixture" });
    try {
      const pending = actor.invoke(...call);
      const rejected = expect(pending).rejects.toThrow();
      await ready;
      actor.close();
      await rejected;
      await Promise.race([
        disconnected,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Token socket remained open")), 2000),
        ),
      ]);
      expect(h.requests).toHaveLength(1);
    } finally {
      actor.close();
      await h.close();
    }
  });

  it("a write that Feishu has received goes on when its caller stops waiting", async () => {
    let received!: () => void;
    const ready = new Promise<void>((resolve) => {
      received = resolve;
    });
    let answered!: (whole: boolean) => void;
    const finished = new Promise<boolean>((resolve) => {
      answered = resolve;
    });
    let answer = () => {};
    const h = await fixture((request, response) => {
      if (request.url?.includes("tenant_access_token")) {
        json(response, { code: 0, expire: 7200, tenant_access_token: "t-synthetic-fixture" });
        return;
      }
      response.on("close", () => answered(response.writableFinished));
      answer = () => json(response, { code: 0, data: {} });
      received();
    });
    const stop = new AbortController();
    try {
      const request = createFeishuRequest(addressOf("feishu"), material);
      const waiting = Effect.runPromise(
        request({ method: "POST", url: "/open-apis/docx/v1/documents" }, () => {}, true),
        { signal: stop.signal },
      );
      const back = expect(waiting).rejects.toBeDefined();
      await ready;
      stop.abort();
      await back;
      // Long enough for a dropped connection to reach the server.
      await new Promise((resolve) => setTimeout(resolve, 50));
      answer();
      expect(await finished).toBe(true);
      // Its own time limit, as the caller's signal did not end it.
      expect(h.requests.at(-1)).toMatchObject({ cancellable: true });
    } finally {
      await h.close();
    }
  });

  it("a write still waiting for the app's token is not sent once its caller stops", async () => {
    let asked!: () => void;
    const ready = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const h = await fixture(() => asked());
    const stop = new AbortController();
    try {
      const request = createFeishuRequest(addressOf("feishu"), material);
      const waiting = Effect.runPromise(
        request({ method: "POST", url: "/open-apis/docx/v1/documents" }, () => {}, true),
        { signal: stop.signal },
      );
      const back = expect(waiting).rejects.toBeDefined();
      await ready;
      stop.abort();
      await back;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.requests).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("closing the account closes the socket of a read that Feishu takes as a POST", async () => {
    let received!: () => void;
    const ready = new Promise<void>((resolve) => {
      received = resolve;
    });
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const h = await fixture((request, response) => {
      if (request.url?.includes("tenant_access_token")) {
        json(response, { code: 0, expire: 7200, tenant_access_token: "t-synthetic-fixture" });
        return;
      }
      response.on("close", closed);
      received();
    });
    const actor = openFeishu(material);
    try {
      const rejected = expect(
        actor.invoke("calendar.events.search", { query: "standup" }),
      ).rejects.toThrow();
      await ready;
      await actor.close();
      await rejected;
      await disconnected;
    } finally {
      await h.close();
    }
  });

  it("the operation deadline also closes a cold-token socket", async () => {
    // Only the deadline's timer is faked: the SDK's own timeout runs on the socket.
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started!: () => void;
    let closed!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const h = await fixture((_request, response) => {
      response.on("close", closed);
      started();
    });
    const actor = openFeishu({ ...material, appId: "cli_deadline_fixture" });
    try {
      const rejected = expect(actor.invoke(...call)).rejects.toMatchObject({
        reason: "provider_unavailable",
        retryable: true,
      });
      await ready;
      rs.advanceTimersByTime(15_000);
      await rejected;
      await disconnected;
      expect(h.requests).toHaveLength(1);
    } finally {
      rs.useRealTimers();
      actor.close();
      await h.close();
    }
  });

  it("maps the real Axios response ceiling to a permanent failure", async () => {
    const h = await fixture((request, response) => {
      if (request.url?.includes("tenant_access_token"))
        json(response, { code: 0, expire: 7200, tenant_access_token: "t-synthetic-fixture" });
      else json(response, { code: 0, data: { content: "x".repeat(300 * 1024) } });
    });
    const actor = openFeishu({ ...material, appId: "cli_size_fixture" });
    try {
      await expect(actor.invoke(...call)).rejects.toMatchObject({
        reason: "provider_response_too_large",
        retryable: false,
      });
    } finally {
      actor.close();
      await h.close();
    }
  });
});
