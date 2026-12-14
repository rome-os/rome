import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { FetchedRequest } from "./delivery.js";
import {
  type DrainMailbox,
  RelayDrainer,
  buildRelayReplayRequest,
  type RelayDrain,
} from "./drainer.js";
import { RELAY_DRAINED_HEADER } from "./protocol.js";
import type { MailboxRequest } from "./receiver.js";

/** A mailbox that keeps every request in memory, or none once full. */
class FakeMailbox implements DrainMailbox {
  readonly kept: Array<FetchedRequest & { mailboxId: string }> = [];
  private readonly cursors = new Map<string, number>();
  full = false;

  keep(mailboxId: string, request: FetchedRequest): "kept" | "full" {
    if (request.seq <= this.cursor(mailboxId)) return "kept";
    if (this.full) return "full";
    this.kept.push({ ...request, mailboxId });
    this.cursors.set(mailboxId, request.seq);
    return "kept";
  }

  cursor(mailboxId: string): number {
    return this.cursors.get(mailboxId) ?? 0;
  }

  status() {
    return [];
  }
}

// A minimal stand-in for the relay's InstanceMailbox DO: on each connection it
// sends `ready` + every un-acked event in seq order, and prunes on `ack`. This
// lets us drive the drainer through real WebSocket frames (black-box) rather
// than poking its internals.
function startFakeRelay(
  events: Array<{ seq: number; body: string; headers?: Record<string, string> }>,
  mailboxId = "mailbox",
) {
  let ackedUpTo = 0;
  let connections = 0;
  let protocolPings = 0;
  let lastConnectUrl: string | undefined;
  let lastAuthHeader: string | undefined;
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (ws: ServerSocket, req: IncomingMessage) => {
    connections++;
    lastConnectUrl = req.url;
    lastAuthHeader = req.headers.authorization;
    const pending = events.filter((e) => e.seq > ackedUpTo);
    ws.send(JSON.stringify({ type: "ready", backlog: pending.length }));
    for (const e of pending) {
      ws.send(
        JSON.stringify({
          type: "event",
          seq: e.seq,
          receivedAt: 0,
          method: "POST",
          path: "/h/mailbox",
          headers: {
            "content-type": "application/json",
            "webhook-id": `id-${e.seq}`,
            ...e.headers,
          },
          body: Buffer.from(e.body).toString("base64"),
        }),
      );
    }
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { type: string; seq?: number };
      if (frame.type === "ack" && typeof frame.seq === "number") {
        ackedUpTo = Math.max(ackedUpTo, frame.seq);
      }
    });
    ws.on("ping", () => {
      protocolPings++;
    });
  });
  const port = (wss.address() as AddressInfo).port;
  return {
    wss,
    drain: (): RelayDrain => ({
      connectUrl: `ws://127.0.0.1:${port}/c/${mailboxId}`,
      drainKey: "test-drain-key",
      targetAppId: "connector",
      targetPath: ["webhook"],
    }),
    ackedUpTo: () => ackedUpTo,
    connections: () => connections,
    protocolPings: () => protocolPings,
    lastConnectUrl: () => lastConnectUrl,
    lastAuthHeader: () => lastAuthHeader,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const DEFAULT_TEST_TIMING = {
  initialBackoffMs: 10,
  maxBackoffMs: 100,
  stableResetMs: 60_000,
} as const;

describe("RelayDrainer", () => {
  let drainer: RelayDrainer | null = null;
  let relay: ReturnType<typeof startFakeRelay> | null = null;

  afterEach(async () => {
    await drainer?.stop();
    drainer = null;
    relay?.wss.close();
    relay = null;
    rs.restoreAllMocks();
  });

  it("hands buffered requests to the mailbox in seq order and acks up to its cursor", async () => {
    relay = startFakeRelay([
      { seq: 1, body: '{"n":1}' },
      { seq: 2, body: '{"n":2}' },
    ]);
    const mailbox = new FakeMailbox();
    drainer = new RelayDrainer([relay.drain()], mailbox);
    drainer.start();

    await waitFor(() => relay!.ackedUpTo() === 2);
    expect(mailbox.kept.map((r) => [r.mailboxId, r.seq])).toEqual([
      ["mailbox", 1],
      ["mailbox", 2],
    ]);
    expect(mailbox.kept[0].body && Buffer.from(mailbox.kept[0].body).toString("utf8")).toBe(
      '{"n":1}',
    );
    expect(mailbox.kept[0].headers["webhook-id"]).toBe("id-1");
    expect(mailbox.kept[0].path).toBe("/h/mailbox");
  });

  it("acks a replayed request the mailbox already kept", async () => {
    relay = startFakeRelay([{ seq: 1, body: "{}" }]);
    const mailbox = new FakeMailbox();
    mailbox.keep("mailbox", {
      seq: 1,
      receivedAt: 0,
      path: "/h/mailbox",
      method: "POST",
      headers: {},
      body: null,
    });
    drainer = new RelayDrainer([relay.drain()], mailbox);
    drainer.start();

    await waitFor(() => relay!.ackedUpTo() === 1);
    expect(mailbox.kept).toHaveLength(1);
  });

  it("stops acking and closes the socket while the mailbox is full, then drains on reconnect", async () => {
    relay = startFakeRelay([{ seq: 1, body: "{}" }]);
    const mailbox = new FakeMailbox();
    mailbox.full = true;
    drainer = new RelayDrainer([relay.drain()], mailbox, DEFAULT_TEST_TIMING);
    drainer.start();

    await waitFor(() => relay!.connections() >= 2);
    expect(relay.ackedUpTo()).toBe(0);

    mailbox.full = false;
    await waitFor(() => relay!.ackedUpTo() === 1);
  });

  it("reports connected status once the socket opens and clears it after stop", async () => {
    relay = startFakeRelay([]);
    drainer = new RelayDrainer([relay.drain()], new FakeMailbox());
    drainer.start();

    await waitFor(() => drainer!.getStatus()[0]?.connected === true);
    expect(drainer.getStatus()[0]).toMatchObject({ targetAppId: "connector", connected: true });

    await drainer.stop();
    expect(drainer.getStatus()).toEqual([]);
  });

  it("uses WebSocket control frames for periodic heartbeats", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      relay = startFakeRelay([]);
      drainer = new RelayDrainer([relay.drain()], new FakeMailbox());
      drainer.start();

      await waitFor(() => drainer!.getStatus()[0]?.connected === true);
      await rs.advanceTimersByTimeAsync(30_000);
      await waitFor(() => relay!.protocolPings() === 1);
    } finally {
      await drainer?.stop();
      drainer = null;
      rs.useRealTimers();
    }
  });

  it("keeps a socket whose relay answers every heartbeat", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      relay = startFakeRelay([]);
      drainer = new RelayDrainer([relay.drain()], new FakeMailbox());
      drainer.start();

      await waitFor(() => drainer!.getStatus()[0]?.connected === true);
      for (let i = 1; i <= 3; i++) {
        await rs.advanceTimersByTimeAsync(30_000);
        await waitFor(() => relay!.protocolPings() === i);
      }
      expect(relay.connections()).toBe(1);
      expect(drainer.getStatus()[0]?.connected).toBe(true);
    } finally {
      await drainer?.stop();
      drainer = null;
      rs.useRealTimers();
    }
  });

  it("drops and reconnects a socket whose relay stops answering heartbeats", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    // A path that stalls after the handshake: the relay never pongs.
    let connections = 0;
    const wss = new WebSocketServer({ port: 0, autoPong: false });
    wss.on("connection", (ws: ServerSocket) => {
      connections++;
      ws.send(JSON.stringify({ type: "ready", backlog: 0 }));
    });
    const port = (wss.address() as AddressInfo).port;
    try {
      drainer = new RelayDrainer(
        [
          {
            connectUrl: `ws://127.0.0.1:${port}/c/mailbox`,
            drainKey: "test-drain-key",
            targetAppId: "connector",
            targetPath: ["webhook"],
          },
        ],
        new FakeMailbox(),
        DEFAULT_TEST_TIMING,
      );
      drainer.start();

      await waitFor(() => drainer!.getStatus()[0]?.connected === true);
      await rs.advanceTimersByTimeAsync(30_000);
      expect(connections).toBe(1);
      await rs.advanceTimersByTimeAsync(30_000);
      await waitFor(() => connections === 2);
    } finally {
      await drainer?.stop();
      drainer = null;
      wss.close();
      rs.useRealTimers();
    }
  });

  it("reports connection uptime and how many requests the mailbox kept", async () => {
    relay = startFakeRelay([
      { seq: 1, body: "{}" },
      { seq: 2, body: "{}" },
    ]);
    drainer = new RelayDrainer([relay.drain()], new FakeMailbox());
    const before = Date.now();
    drainer.start();

    await waitFor(() => relay!.ackedUpTo() === 2);
    const status = drainer.getStatus()[0];
    expect(status.connected).toBe(true);
    expect(status.connectedSince).toBeGreaterThanOrEqual(before);
    expect(status.backlog).toBe(2);
    expect(status.deliveredCount).toBe(2);
    expect(status.lastEventAt).toBeGreaterThanOrEqual(status.connectedSince!);
  });

  it("presents the drain key as an Authorization bearer header, never on the URL", async () => {
    relay = startFakeRelay([]);
    const base = relay.drain();
    // A pasted connectUrl may carry a query (e.g. a stale `?t=` credential) or
    // `user:pass@` userinfo; the dialed URL must be the bare mailbox path and
    // the handshake must carry only the bearer key (no Basic auth).
    const withSecrets = new URL(`${base.connectUrl}?region=us&t=stale-pasted-key`);
    withSecrets.username = "stale-user";
    withSecrets.password = "stale-pass";
    drainer = new RelayDrainer(
      [{ ...base, connectUrl: withSecrets.toString() }],
      new FakeMailbox(),
    );
    drainer.start();

    await waitFor(() => drainer!.getStatus()[0]?.connected === true);
    expect(relay.lastAuthHeader()).toBe("Bearer test-drain-key");
    expect(relay.lastConnectUrl()).toBe("/c/mailbox");
  });

  it("ignores a duplicate start() instead of opening a second socket per drain", async () => {
    relay = startFakeRelay([]);
    drainer = new RelayDrainer([relay.drain()], new FakeMailbox());
    drainer.start();
    await waitFor(() => drainer!.getStatus()[0]?.connected === true);
    drainer.start();

    // Give a stray second connection a chance to land, then assert it didn't.
    await new Promise((r) => setTimeout(r, 100));
    expect(relay.connections()).toBe(1);
    expect(drainer.getStatus()).toHaveLength(1);
  });

  it("reload swaps the live connection to a new mailbox and drains it", async () => {
    relay = startFakeRelay([{ seq: 1, body: '{"from":"a"}' }]);
    const second = startFakeRelay([{ seq: 1, body: '{"from":"b"}' }], "other");
    const mailbox = new FakeMailbox();
    drainer = new RelayDrainer([relay.drain()], mailbox);
    drainer.start();
    await waitFor(() => relay!.ackedUpTo() === 1);

    // Reconfigure (as the settings UI does) to a different mailbox.
    await drainer.reload([second.drain()]);

    try {
      await waitFor(() => second.ackedUpTo() === 1);
      expect(
        mailbox.kept.map((r) => [r.mailboxId, Buffer.from(r.body ?? []).toString("utf8")]),
      ).toEqual([
        ["mailbox", '{"from":"a"}'],
        ["other", '{"from":"b"}'],
      ]);
    } finally {
      second.wss.close();
    }
  });
});

describe("DrainConnection reconnect discipline", () => {
  let drainer: RelayDrainer | null = null;

  afterEach(async () => {
    await drainer?.stop();
    drainer = null;
  });

  // A relay that closes every socket the moment it opens — the shape of the
  // "superseded" duel (two drainers with the same credentials kicking each
  // other) and of a broken proxy. The old reset-backoff-on-open behavior
  // reconnects at the initial delay forever here.
  function startSlammingRelay() {
    let connections = 0;
    const wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws: ServerSocket) => {
      connections++;
      ws.close(1000, "superseded");
    });
    const port = (wss.address() as AddressInfo).port;
    const drain: RelayDrain = {
      connectUrl: `ws://127.0.0.1:${port}/c/mailbox`,
      drainKey: "test-drain-key",
      targetAppId: "connector",
      targetPath: ["webhook"],
    };
    return { wss, drain, connections: () => connections };
  }

  it("keeps escalating backoff when sockets open but die immediately", async () => {
    const relay = startSlammingRelay();
    try {
      drainer = new RelayDrainer([relay.drain], new FakeMailbox(), {
        initialBackoffMs: 100,
        maxBackoffMs: 1_600,
        stableResetMs: 60_000,
      });
      drainer.start();

      await new Promise((r) => setTimeout(r, 1_200));
      // Equal jitter keeps each delay >= base/2, and bases double per attempt
      // (100, 200, 400, 800, ...), so 1.2s admits at most ~6 connections. The
      // old reset-on-open behavior would produce ~20.
      expect(relay.connections()).toBeGreaterThanOrEqual(2);
      expect(relay.connections()).toBeLessThanOrEqual(6);
    } finally {
      await drainer?.stop();
      drainer = null;
      relay.wss.close();
    }
  });

  it("resets backoff only after a connection stays open for stableResetMs", async () => {
    let connections = 0;
    let stableClosedAt = 0;
    let reconnectAfterStableAt = 0;
    const wss = new WebSocketServer({ port: 0 });
    wss.on("connection", (ws: ServerSocket) => {
      connections++;
      if (connections <= 4) {
        ws.close(1000, "flaky");
        return;
      }
      if (connections === 5) {
        // Outlives stableResetMs (150ms), earning a backoff reset, then drops.
        setTimeout(() => {
          stableClosedAt = Date.now();
          ws.close(1000, "server restart");
        }, 400);
        return;
      }
      reconnectAfterStableAt = Date.now();
    });
    const port = (wss.address() as AddressInfo).port;
    const drain: RelayDrain = {
      connectUrl: `ws://127.0.0.1:${port}/c/mailbox`,
      drainKey: "test-drain-key",
      targetAppId: "connector",
      targetPath: ["webhook"],
    };
    try {
      drainer = new RelayDrainer([drain], new FakeMailbox(), {
        initialBackoffMs: 300,
        maxBackoffMs: 10_000,
        stableResetMs: 150,
      });
      drainer.start();

      await waitFor(() => connections >= 6, 15_000);
      // Four instant deaths escalate the base to 4.8s (min delay 2.4s with
      // equal jitter). The stable connection resets it, so the post-stable
      // reconnect must arrive within the initial backoff (<= 300ms + margin),
      // not the escalated one.
      expect(reconnectAfterStableAt - stableClosedAt).toBeLessThan(1_500);
    } finally {
      await drainer?.stop();
      drainer = null;
      wss.close();
    }
  });

  it("honors Retry-After on a 429 handshake rejection", async () => {
    let attempts = 0;
    const server = createServer((_req, res) => {
      attempts++;
      res.writeHead(429, { "Retry-After": "1", "Content-Length": "0", Connection: "close" });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const drain: RelayDrain = {
      connectUrl: `ws://127.0.0.1:${port}/c/mailbox`,
      drainKey: "test-drain-key",
      targetAppId: "connector",
      targetPath: ["webhook"],
    };
    try {
      // Tight local backoff: if Retry-After were ignored, 1.6s would fit ~10
      // attempts; honoring the 1s header admits at most the initial try + one
      // retry (+ one more at the margin).
      drainer = new RelayDrainer([drain], new FakeMailbox(), {
        initialBackoffMs: 100,
        maxBackoffMs: 400,
        stableResetMs: 60_000,
      });
      drainer.start();

      await new Promise((r) => setTimeout(r, 1_600));
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(attempts).toBeLessThanOrEqual(3);
      expect(drainer.getStatus()[0]?.lastTransportError).toMatch(/429/);
    } finally {
      await drainer?.stop();
      drainer = null;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("treats Retry-After as a floor: it never shortens an escalated backoff", async () => {
    let attempts = 0;
    const server = createServer((_req, res) => {
      attempts++;
      res.writeHead(429, { "Retry-After": "1", "Content-Length": "0", Connection: "close" });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    const drain: RelayDrain = {
      connectUrl: `ws://127.0.0.1:${port}/c/mailbox`,
      drainKey: "test-drain-key",
      targetAppId: "connector",
      targetPath: ["webhook"],
    };
    try {
      // Local backoff (4s base, equal jitter → delay >= 2s) already exceeds the
      // 1s Retry-After. Honoring the header as an override would retry at
      // ~1-1.25s; as a floor, no retry may happen before 2s.
      drainer = new RelayDrainer([drain], new FakeMailbox(), {
        initialBackoffMs: 4_000,
        maxBackoffMs: 8_000,
        stableResetMs: 60_000,
      });
      drainer.start();

      await new Promise((r) => setTimeout(r, 1_900));
      expect(attempts).toBe(1);
      // The retry does still happen, on the local schedule (within 4s + margin).
      await waitFor(() => attempts >= 2, 3_000);
    } finally {
      await drainer?.stop();
      drainer = null;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("buildRelayReplayRequest", () => {
  const request = (headers: Record<string, string>, query = ""): MailboxRequest => ({
    id: "mb1:1",
    path: [],
    method: "POST",
    query: new URLSearchParams(query),
    headers: new Headers(headers),
    body: new Uint8Array(0),
    receivedAt: new Date(0),
  });

  it("stamps the drained header as Rome's own", () => {
    const req = buildRelayReplayRequest(
      ["webhook"],
      request({ "content-type": "application/json", "x-rome-internal-relay-drained": "spoofed" }),
    );
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers[RELAY_DRAINED_HEADER]).toBe("1");
    expect(req.caller).toEqual({ kind: "anonymous" });
  });

  it("carries the posted query through to the dispatched request", () => {
    const req = buildRelayReplayRequest(
      ["webhook"],
      request({}, "challenge=abc&hub.mode=subscribe"),
    );
    expect(req.query.get("challenge")).toBe("abc");
    expect(req.query.get("hub.mode")).toBe("subscribe");
  });

  it("delivers to the app's declared path", () => {
    expect(buildRelayReplayRequest(["webhook"], request({})).path).toEqual(["webhook"]);
  });
});
