import { afterEach, describe, expect, it, rs as vi } from "@rstest/core";
import {
  connectGateway,
  PROBE_IDLE_MS,
  PROBE_TARGET,
  PROBE_TIMEOUT_MS,
  type ClientSocket,
} from "./client.js";
import { CLOSE } from "./protocol.js";
import {
  decodeMeta,
  encodeFrame,
  encodeMeta,
  FRAME_HEADER_BYTES,
  FRAME_TYPE,
  MAX_FRAME_BYTES,
  parseFrame,
  type Frame,
} from "./frame.js";

class Socket implements ClientSocket {
  readyState = 0;
  bufferedAmount = 0;
  /** Like the Gateway, answer a probe on a connection it relays for. */
  answersProbes = true;
  sent: (string | Uint8Array)[] = [];
  listeners = new Map<string, ((event: never) => void)[]>();
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(data: string | Uint8Array) {
    this.sent.push(data);
    const probe = typeof data === "string" ? JSON.parse(data) : null;
    if (this.answersProbes && probe?.to === PROBE_TARGET) {
      const answer = { id: probe.id, type: "error", code: "target_unavailable" };
      queueMicrotask(() => this.emit("message", { data: JSON.stringify(answer) }));
    }
  }
  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", { code });
  }
}
afterEach(() => {
  vi.useRealTimers();
});
function fixture(
  onNotification?: (notification: unknown) => void,
  onBadge?: (badge: unknown) => void,
) {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  const messages = vi.fn();
  const frames = vi.fn();
  const statuses = vi.fn();
  const factory = vi.fn((_url: string, _authorization: string) => {
    const socket = new Socket();
    sockets.push(socket);
    return socket;
  });
  const client = connectGateway({
    gatewayUrl: "wss://gateway.test/connect",
    getToken: () => `romedev_${"a".repeat(43)}`,
    createSocket: factory,
    onMessage: messages,
    onFrame: frames,
    onStatus: statuses,
    onNotification,
    onBadge,
    random: () => 0.5,
  });
  return { client, sockets, factory, messages, frames, statuses };
}
describe("notifications", () => {
  const notification = {
    title: "Rome",
    body: "Your report is ready",
    level: "active",
    instanceId: "inst-1",
    chatId: "chat_1",
  };
  const frame = { type: "notification", ...notification };
  it("hands a notification to onNotification, not onMessage", () => {
    const onNotification = vi.fn();
    const f = fixture(onNotification);
    f.sockets[0].open();
    f.sockets[0].emit("message", { data: JSON.stringify(frame) });
    expect(onNotification).toHaveBeenCalledExactlyOnceWith(notification);
    expect(f.messages).not.toHaveBeenCalled();
    f.client.stop();
  });
  it("drops a notification when no handler is set and keeps relaying messages", () => {
    const f = fixture();
    f.sockets[0].open();
    f.sockets[0].emit("message", { data: JSON.stringify(frame) });
    expect(f.messages).not.toHaveBeenCalled();
    f.sockets[0].emit("message", {
      data: JSON.stringify({ id: "a", from: "peer", payload: { type: "notification" } }),
    });
    expect(f.messages).toHaveBeenCalledOnce();
    f.client.stop();
  });
  it("ignores invalid notifications and a handler that throws", () => {
    const onNotification = vi.fn(() => {
      throw new Error("boom");
    });
    const f = fixture(onNotification);
    f.sockets[0].open();
    f.sockets[0].emit("message", { data: JSON.stringify({ ...frame, body: 5 }) });
    f.sockets[0].emit("message", { data: JSON.stringify({ ...frame, id: "x", from: "peer" }) });
    expect(onNotification).not.toHaveBeenCalled();
    f.sockets[0].emit("message", { data: JSON.stringify(frame) });
    expect(onNotification).toHaveBeenCalledOnce();
    f.sockets[0].emit("message", {
      data: JSON.stringify({ id: "b", from: "peer", payload: "still works" }),
    });
    expect(f.messages).toHaveBeenCalledOnce();
    f.client.stop();
  });
});

describe("badges", () => {
  const alert = {
    type: "notification",
    title: "Rome",
    body: "Your report is ready",
    instanceId: "inst-1",
  };
  it("hands an alert's badge to onBadge and the alert to onNotification", () => {
    const onNotification = vi.fn();
    const onBadge = vi.fn();
    const f = fixture(onNotification, onBadge);
    f.sockets[0].open();
    f.sockets[0].emit("message", { data: JSON.stringify({ ...alert, badge: 3 }) });
    expect(onBadge).toHaveBeenCalledExactlyOnceWith({ instanceId: "inst-1", count: 3 });
    expect(onNotification).toHaveBeenCalledOnce();
    f.client.stop();
  });
  it("hands a count-only notification to onBadge alone", () => {
    const onNotification = vi.fn();
    const onBadge = vi.fn();
    const f = fixture(onNotification, onBadge);
    f.sockets[0].open();
    f.sockets[0].emit("message", {
      data: JSON.stringify({ type: "notification", instanceId: "inst-1", badge: 0 }),
    });
    expect(onBadge).toHaveBeenCalledExactlyOnceWith({ instanceId: "inst-1", count: 0 });
    expect(onNotification).not.toHaveBeenCalled();
    expect(f.messages).not.toHaveBeenCalled();
    f.client.stop();
  });
  it("ignores a bad badge, a relayed one, and a handler that throws", () => {
    const onBadge = vi.fn(() => {
      throw new Error("boom");
    });
    const onNotification = vi.fn();
    const f = fixture(onNotification, onBadge);
    f.sockets[0].open();
    for (const badge of [-1, 1.5, "2"]) {
      f.sockets[0].emit("message", { data: JSON.stringify({ ...alert, badge }) });
    }
    f.sockets[0].emit("message", {
      data: JSON.stringify({
        type: "notification",
        instanceId: "inst-1",
        badge: 2,
        id: "x",
        from: "p",
      }),
    });
    expect(onBadge).not.toHaveBeenCalled();
    // A bad badge leaves the alert itself to show.
    expect(onNotification).toHaveBeenCalledTimes(3);
    f.sockets[0].emit("message", { data: JSON.stringify({ ...alert, badge: 1 }) });
    expect(onBadge).toHaveBeenCalledOnce();
    expect(onNotification).toHaveBeenCalledTimes(4);
    f.client.stop();
  });
});

describe("device connection helper", () => {
  it("uses a header credential, rejects offline sends, and never queues or resends after disconnect", async () => {
    const f = fixture();
    expect(f.factory).toHaveBeenCalledWith(
      "wss://gateway.test/connect",
      `Bearer romedev_${"a".repeat(43)}`,
    );
    const envelope = { id: "one", to: "target", payload: "hello" };
    expect(f.client.send(envelope)).toBe(false);
    f.sockets[0].open();
    expect(f.client.send({ ...envelope, payload: undefined })).toBe(false);
    expect(f.client.send({ ...envelope, payload: () => null })).toBe(false);
    expect(f.client.send(envelope)).toBe(true);
    f.sockets[0].close();
    await vi.advanceTimersByTimeAsync(1000);
    f.sockets[1].open();
    expect(f.sockets[1].sent).toEqual([]);
    f.sockets[0].emit("message", {
      data: JSON.stringify({ id: "old", from: "source", payload: "no" }),
    });
    expect(f.messages).not.toHaveBeenCalled();
    f.sockets[1].emit("message", {
      data: JSON.stringify({ id: "new", from: "source", payload: "yes" }),
    });
    expect(f.messages).toHaveBeenCalledOnce();
    f.client.stop();
  });
  it("delivers binary messages as frames and drops unparseable binary", () => {
    const f = fixture();
    f.sockets[0].open();
    const frame: Frame = {
      type: FRAME_TYPE.response,
      id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      peer: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      meta: encodeMeta({ type: "response", ok: true, result: {} }),
      body: Uint8Array.from([0, 255, 1]),
    };
    f.sockets[0].emit("message", { data: Buffer.from(encodeFrame(frame)) });
    f.sockets[0].emit("message", { data: encodeFrame(frame).buffer });
    f.sockets[0].emit("message", { data: Buffer.from([1, 2, 3]) });
    expect(f.frames).toHaveBeenCalledTimes(2);
    expect(f.messages).not.toHaveBeenCalled();
    const received: Frame = f.frames.mock.calls[0][0];
    expect(received).toMatchObject({ type: 2, id: frame.id, peer: frame.peer });
    expect(Array.from(received.body)).toEqual([0, 255, 1]);
    f.sockets[0].emit("message", {
      data: JSON.stringify({ id: "text", from: "source", payload: "yes" }),
    });
    expect(f.messages).toHaveBeenCalledOnce();
    expect(f.frames).toHaveBeenCalledTimes(2);
    f.client.stop();
  });
  it("sends request and response frames as binary without queueing", async () => {
    const f = fixture();
    const frame: Frame = {
      type: FRAME_TYPE.request,
      id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      peer: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      meta: encodeMeta({ type: "request", action: "exec", args: {} }),
      body: Uint8Array.from([0, 255]),
    };
    expect(f.client.sendFrame(frame)).toBe(false);
    f.sockets[0].open();
    expect(f.client.sendFrame({ ...frame, type: FRAME_TYPE.routeError })).toBe(false);
    expect(f.client.sendFrame({ ...frame, peer: "caller" })).toBe(false);
    expect(f.client.sendFrame(frame)).toBe(true);
    expect(f.sockets[0].sent).toHaveLength(1);
    const sent = parseFrame(f.sockets[0].sent[0] as Uint8Array);
    expect(sent).toMatchObject({ type: 1, id: frame.id, peer: frame.peer });
    expect(decodeMeta(sent!.meta)).toEqual({ type: "request", action: "exec", args: {} });
    expect(Array.from(sent!.body)).toEqual([0, 255]);
    f.sockets[0].close();
    await vi.advanceTimersByTimeAsync(1000);
    f.sockets[1].open();
    expect(f.sockets[1].sent).toEqual([]);
    f.sockets[0].emit("message", { data: Buffer.from(encodeFrame(frame)) });
    expect(f.frames).not.toHaveBeenCalled();
    f.client.stop();
    expect(f.client.sendFrame(frame)).toBe(false);
  });
  it("refuses a frame over the Gateway limit without sending it or closing the socket", () => {
    const f = fixture();
    f.sockets[0].open();
    const meta = encodeMeta({ type: "request", action: "exec", args: {} });
    const fits = MAX_FRAME_BYTES - FRAME_HEADER_BYTES - meta.byteLength;
    const frame = (bodyBytes: number): Frame => ({
      type: FRAME_TYPE.request,
      id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      peer: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      meta,
      body: new Uint8Array(bodyBytes),
    });
    expect(f.client.sendFrame(frame(fits + 1))).toBe(false);
    expect(f.sockets[0].sent).toEqual([]);
    expect(f.sockets[0].readyState).toBe(1);
    expect(f.client.sendFrame(frame(fits))).toBe(true);
    expect((f.sockets[0].sent[0] as Uint8Array).byteLength).toBe(MAX_FRAME_BYTES);
    expect(f.client.sendFrame(frame(1))).toBe(true);
    f.client.stop();
  });
  it.each([
    CLOSE.revoked,
    CLOSE.superseded,
  ])("stops reconnecting on terminal close %s", async (code) => {
    const f = fixture();
    f.sockets[0].open();
    f.sockets[0].close(code);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.factory).toHaveBeenCalledTimes(1);
    expect(f.client.send({ id: "no", to: "target", payload: null })).toBe(false);
    f.client.stop();
  });
  it("backs off immediate failures, times out stuck handshakes, and cancels retries on stop", async () => {
    const f = fixture();
    f.sockets[0].open();
    f.sockets[0].close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.factory).toHaveBeenCalledTimes(2);
    f.sockets[1].open();
    f.sockets[1].close();
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.factory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.factory).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.sockets[2].readyState).toBe(3);
    f.client.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.factory).toHaveBeenCalledTimes(3);
  });
  it("leaves message sizes and pending send buffers to the socket adapter", () => {
    const f = fixture();
    f.sockets[0].open();
    f.sockets[0].bufferedAmount = 128 * 1024 * 1024;
    const payload = "x".repeat(33 * 1024 * 1024);
    expect(f.client.send({ id: "large", to: "target", payload })).toBe(true);
    expect((f.sockets[0].sent[0] as string).length).toBeGreaterThan(payload.length);
    f.sockets[0].emit("message", {
      data: JSON.stringify({ id: "large", from: "target", payload }),
    });
    expect(f.messages).toHaveBeenCalledOnce();
    expect(f.messages.mock.calls[0][0].payload.length).toBe(payload.length);
    expect(f.sockets[0].readyState).toBe(1);
    f.client.stop();
  });
  it.each([
    "wss://gateway.test/connect",
    "ws://localhost:8080/connect",
    "ws://127.0.0.1:8080/connect",
    "ws://[::1]:8080/connect",
  ])("connects to an allowed Gateway URL %s", (gatewayUrl) => {
    const factory = vi.fn(() => new Socket());
    const client = connectGateway({
      gatewayUrl,
      getToken: () => `romedev_${"a".repeat(43)}`,
      createSocket: factory,
      onMessage: vi.fn(),
    });
    expect(factory).toHaveBeenCalledWith(gatewayUrl, `Bearer romedev_${"a".repeat(43)}`);
    client.stop();
  });
  it("rejects credentials and plaintext transport outside loopback", () => {
    for (const gatewayUrl of [
      "ws://gateway.test",
      "ws://192.168.1.10",
      "ws://0.0.0.0",
      "ws://[::]",
      "ws://localhost.example",
      "ws://127.0.0.1.example",
      "http://127.0.0.1",
      "ws://user:secret@127.0.0.1",
      "ws://localhost/?token=secret",
      "ws://[::1]/#secret",
      "wss://user:secret@gateway.test",
      "wss://gateway.test/?token=secret",
    ]) {
      expect(() =>
        connectGateway({
          gatewayUrl,
          getToken: () => `romedev_${"a".repeat(43)}`,
          createSocket: vi.fn(),
          onMessage: vi.fn(),
        }),
      ).toThrow();
    }
  });
  it("validates refreshed Gateway URLs before sending credentials on reconnect", async () => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    const factory = vi.fn(() => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    });
    const beforeConnect = vi
      .fn()
      .mockResolvedValueOnce("wss://gateway.test/connect")
      .mockResolvedValueOnce("ws://gateway.test/connect")
      .mockResolvedValueOnce("ws://127.0.0.1:8080/connect");
    const client = connectGateway({
      gatewayUrl: "wss://gateway.test/connect",
      getToken: () => `romedev_${"a".repeat(43)}`,
      createSocket: factory,
      onMessage: vi.fn(),
      beforeConnect,
      random: () => 0.5,
    });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].open();
    sockets[0].close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(beforeConnect).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenLastCalledWith(
      "ws://127.0.0.1:8080/connect",
      `Bearer romedev_${"a".repeat(43)}`,
    );
    client.stop();
  });
});

describe("JWT connections", () => {
  const jwt = (n: number) => `eyJ${n}.e30.sig`;
  function jwtFixture(fetchStatus = 200) {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    const factory = vi.fn((_url: string, _authorization: string) => {
      const socket = new Socket();
      sockets.push(socket);
      return socket;
    });
    let issued = 0;
    const getToken = vi.fn(() => jwt(++issued));
    const reauth = vi.fn(async (_url: URL | string, _init?: RequestInit) =>
      Response.json({}, { status: fetchStatus }),
    );
    const client = connectGateway({
      gatewayUrl: "wss://gateway.test/connect",
      getToken,
      fetch: reauth as unknown as typeof fetch,
      createSocket: factory,
      onMessage: vi.fn(),
      random: () => 0.5,
    });
    return { client, sockets, factory, getToken, reauth };
  }

  it("takes a fresh token for every connect and reconnect", async () => {
    const f = jwtFixture();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.factory).toHaveBeenLastCalledWith("wss://gateway.test/connect", `Bearer ${jwt(1)}`);
    f.sockets[0].open();
    f.sockets[0].close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.factory).toHaveBeenLastCalledWith("wss://gateway.test/connect", `Bearer ${jwt(2)}`);
    f.client.stop();
  });

  it("refreshes the deadline every 60 seconds with a fresh token while connected", async () => {
    const f = jwtFixture();
    await vi.advanceTimersByTimeAsync(0);
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(f.reauth).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.reauth).toHaveBeenCalledTimes(1);
    const [url, init] = f.reauth.mock.calls[0];
    expect(String(url)).toBe("https://gateway.test/reauth");
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: `Bearer ${jwt(2)}` } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.reauth.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: `Bearer ${jwt(3)}` },
    });
    f.client.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.reauth).toHaveBeenCalledTimes(2);
  });

  it("stops refreshing once the connection closes", async () => {
    const f = jwtFixture();
    await vi.advanceTimersByTimeAsync(0);
    f.sockets[0].open();
    f.sockets[0].close(1006);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.reauth).not.toHaveBeenCalled();
    f.client.stop();
  });

  it("reconnects when the Gateway reports no live connection", async () => {
    const f = jwtFixture(404);
    await vi.advanceTimersByTimeAsync(0);
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets[0].readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.factory).toHaveBeenCalledTimes(2);
    f.client.stop();
  });

  it("leaves the connection to expire when the refresh is rejected", async () => {
    const f = jwtFixture(401);
    await vi.advanceTimersByTimeAsync(0);
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sockets[0].readyState).toBe(1);
    f.client.stop();
  });

  it("reconnects with a fresh token after close 4004", async () => {
    const f = jwtFixture();
    await vi.advanceTimersByTimeAsync(0);
    f.sockets[0].open();
    f.sockets[0].close(CLOSE.expired);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.factory).toHaveBeenCalledTimes(2);
    expect(f.factory).toHaveBeenLastCalledWith("wss://gateway.test/connect", `Bearer ${jwt(2)}`);
    f.client.stop();
  });

  it("does not refresh a device token connection", async () => {
    vi.useFakeTimers();
    const reauth = vi.fn();
    const socket = new Socket();
    const client = connectGateway({
      gatewayUrl: "wss://gateway.test/connect",
      getToken: () => `romedev_${"a".repeat(43)}`,
      fetch: reauth as unknown as typeof fetch,
      createSocket: () => socket,
      onMessage: vi.fn(),
    });
    socket.open();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(reauth).not.toHaveBeenCalled();
    client.stop();
  });
});

describe("Gateway probe", () => {
  const probesSent = (socket: Socket) =>
    socket.sent.filter((data) => typeof data === "string" && data.includes(PROBE_TARGET));

  it("probes a quiet connection and keeps it when the Gateway answers", async () => {
    const f = fixture();
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(PROBE_IDLE_MS - 1);
    expect(probesSent(f.sockets[0])).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(probesSent(f.sockets[0])[0] as string)).toEqual({
      id: "gateway-probe-1",
      to: PROBE_TARGET,
      payload: null,
    });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(f.sockets[0].readyState).toBe(1);
    expect(f.factory).toHaveBeenCalledTimes(1);
    // The answer is the probe's own, not a route error for the caller.
    expect(f.messages).not.toHaveBeenCalled();
    f.client.stop();
  });

  it("drops a connection the Gateway does not answer and reconnects", async () => {
    const f = fixture();
    f.sockets[0].answersProbes = false;
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(PROBE_IDLE_MS + PROBE_TIMEOUT_MS - 1);
    expect(f.sockets[0].readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sockets[0].readyState).toBe(3);
    expect(f.statuses).toHaveBeenLastCalledWith("retrying");
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.factory).toHaveBeenCalledTimes(2);
    f.client.stop();
  });

  it("does not probe while the Gateway sends messages", async () => {
    const f = fixture();
    f.sockets[0].answersProbes = false;
    f.sockets[0].open();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(PROBE_IDLE_MS - 1000);
      f.sockets[0].emit("message", {
        data: JSON.stringify({ id: `m${i}`, from: "peer", payload: null }),
      });
    }
    expect(probesSent(f.sockets[0])).toEqual([]);
    expect(f.sockets[0].readyState).toBe(1);
    f.client.stop();
  });

  it("counts any message as the answer", async () => {
    const f = fixture();
    f.sockets[0].answersProbes = false;
    f.sockets[0].open();
    await vi.advanceTimersByTimeAsync(PROBE_IDLE_MS);
    expect(probesSent(f.sockets[0])).toHaveLength(1);
    f.sockets[0].emit("message", { data: new Uint8Array([1, 2, 3]) });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(f.sockets[0].readyState).toBe(1);
    f.client.stop();
  });

  it("passes on route errors for other ids", async () => {
    const f = fixture();
    f.sockets[0].open();
    const error = { id: "request-1", type: "error", code: "target_unavailable" };
    f.sockets[0].emit("message", { data: JSON.stringify(error) });
    expect(f.messages).toHaveBeenCalledExactlyOnceWith(error);
    f.client.stop();
  });

  it("stops probing once the connection stops", async () => {
    const f = fixture();
    f.sockets[0].open();
    f.client.stop();
    await vi.advanceTimersByTimeAsync(PROBE_IDLE_MS * 3);
    expect(probesSent(f.sockets[0])).toEqual([]);
  });
});
