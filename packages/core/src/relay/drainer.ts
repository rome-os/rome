import { WebSocket, type RawData } from "ws";
import { createLogger } from "../logger.js";
import type { RomeAppCaller } from "@rome-os/app-runtime";
import {
  type ClientFrame,
  PROTOCOL_HEADER,
  type RequestOutcome,
  type ServerFrame,
} from "./protocol.js";
import { answerOfStatus, appApiRequestOf, destinationOf, mailboxRequest } from "./router.js";

// The drainer is the relay's trusted client. It asks the relay at connect to
// send requests, and answers each by its id from its handler's status: 2xx
// taken; 408, 409, 425, 429 and 503 not yet; any other 4xx but 404 and 405
// rejected; anything else, a throw, or no answer within REQUEST_TIMEOUT_MS,
// failed. The relay sends one request per path at a time and keeps the ones
// answered not yet or failed, so requests of different paths are answered side
// by side (design issue #3322, D10). Every service that has no URL of its own
// yet posts to the mailbox's bare URL, which is one path, so a request there
// keeps the old contract's bounds: a failure is answered not yet and tried
// again, each attempt gets at most DELIVERY_ATTEMPT_TIMEOUT_MS, and
// DELIVERY_BUDGET_MS after it first arrived it is answered rejected, which
// drops it.
//
// A relay that predates requests sends events instead. For those the contract
// is the old one: it acknowledges
// every event it receives within DELIVERY_BUDGET_MS of its first attempt,
// whatever the local handler does, so the relay needs no budget of its own. Handlers are untrusted: one may fail, answer anything, throw or
// never return, and none of that holds the mailbox past the budget. Within the
// budget it delivers in seq order and acks only after a 2xx, a terminal 4xx, or
// giving up, so delivery is at-least-once and a handler must be idempotent. When
// an attempt outlasts its timeout the drain stops waiting and aborts the
// attempt's signal. A handler is not cancelled: one that ignores the signal
// (today every production handler does) keeps running while the next attempt
// starts, so it may see the same event more than once at a time. A connection
// handler that waits longer than one attempt for Chats to record a message
// (DELIVERY_ACCEPT_TIMEOUT_MS) is timed out first, and Chats records the
// message once. The budget lives in memory, so a restart starts it again for
// the event the relay replays.

const log = createLogger("relay-drainer");

// A socket that misses one pong is terminated at the next ping, so a stalled
// path is dropped within two intervals instead of when TCP gives up minutes
// later. While the relay keeps such a socket, its mailbox DO cannot hibernate
// and bills Durable Object duration.
const PING_INTERVAL_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const DELIVERY_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 60_000] as const;
/**
 * How long a drain keeps delivering one event, from its first attempt, before
 * it acks and drops it.
 */
export const DELIVERY_BUDGET_MS = 120_000;
/** How long one attempt may take before it counts as failed. */
const DELIVERY_ATTEMPT_TIMEOUT_MS = 30_000;
/** How long a drainer waits on its handler for one request before it answers
 *  failed. The relay counts a request unanswered after 5 minutes as failed, so
 *  this answers first. */
const REQUEST_TIMEOUT_MS = 4 * 60_000;

/** Reconnect timing. Injectable so reconnect tests can compress the schedule. */
export interface DrainTiming {
  initialBackoffMs: number;
  maxBackoffMs: number;
  /**
   * How long a socket must stay open before its backoff resets. Resetting on
   * `open` would turn an opens-then-immediately-dies failure mode — a broken
   * proxy, or two drainers holding the same credentials being alternately
   * "superseded" by the mailbox DO — into a ~1/s reconnect storm that burns
   * the relay's Cloudflare request quota (observed live: ~80k connects/day
   * from one mailbox). A connection only proves itself by staying up.
   */
  stableResetMs: number;
  /** How long after a request on the mailbox's bare URL first arrives it is
   *  answered rejected. DELIVERY_BUDGET_MS when left out. */
  bareBudgetMs?: number;
}

export const DEFAULT_DRAIN_TIMING: DrainTiming = {
  initialBackoffMs: 1_000,
  // A short ceiling still draws thousands of connects/day per instance while
  // the relay is unreachable. A webhook backlog is fully replayed on
  // reconnect, so a long ceiling costs only delivery latency while offline,
  // not data.
  maxBackoffMs: 15 * 60_000,
  stableResetMs: 60_000,
};

// 4xx statuses that are commonly transient — the consumer may accept the same
// payload on a later replay (timeout, lock conflict, rate limit). Treat these
// like a 5xx (bounded retry, then drop) instead of dropping at once. Every
// other 4xx is a terminal client error (e.g. 401 bad signature) and is acked so
// it doesn't poison-loop and head-of-line block every later seq.
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);

export interface RelayDrain {
  /** wss URL of the mailbox drain endpoint, e.g. `wss://relay/c/{mailboxId}`. */
  connectUrl: string;
  /** Drain key proving the right to drain this mailbox (presented as `Authorization: Bearer`). */
  drainKey: string;
  /** App id whose api handler receives drained webhooks (e.g. "connector"). */
  targetAppId: string;
  /** App-api sub-path the webhook is delivered to (e.g. ["webhook"]). */
  targetPath: string[];
}

export interface DrainEvent {
  seq: number;
  method: string;
  headers: Record<string, string>;
  /** Raw request body, or null when the original deposit had no body. */
  body: Uint8Array | null;
  path: string;
}

/**
 * Delivers a drained event to its local target. `status` follows HTTP
 * semantics: only 2xx counts as handled (ack); a terminal 4xx is permanently
 * rejected (ack to drop and avoid a poison-redelivery loop); everything else —
 * 5xx, a transient 4xx (see RETRYABLE_4XX: 408/409/425/429), a non-2xx like a
 * 3xx that no app code handled, a thrown error, or an attempt that outlasts its
 * timeout — is retried within DELIVERY_BUDGET_MS, then acked and dropped, so
 * one event never holds the mailbox. A transport reconnect preserves the
 * current delivery's attempts and deadline.
 */
export type DeliverFn = (
  drain: RelayDrain,
  event: DrainEvent,
  /** Aborted when the attempt times out, for a handler that can stop early.
   *  The drain stops waiting either way. */
  signal: AbortSignal,
) => Promise<{ status: number; retryAfter?: string | null }>;

/** App-api request shape (structurally `RomeAppApiRequest`) the replay dispatches. */
export interface RelayReplayRequest {
  method: string;
  path: string[];
  headers: Record<string, string>;
  query: URLSearchParams;
  body?: Uint8Array;
  caller: RomeAppCaller;
}

/**
 * Map a drained event onto an in-process app-api request. Two trust boundaries
 * are enforced here, since the depositor (the external webhook sender) controls
 * both the event headers and path:
 *   - reserved `x-rome-internal-*` headers are stripped before stamping
 *     RELAY_DRAINED_HEADER, so a depositor can't forge an internal-only header;
 *   - the deposited query string is carried through (handlers that verify a
 *     challenge param on the query would otherwise see a malformed request).
 */
export function buildRelayReplayRequest(drain: RelayDrain, event: DrainEvent): RelayReplayRequest {
  return appApiRequestOf(mailboxRequest(event, []), drain.targetPath);
}

export interface RelayFailure {
  /** Null when the failure happened before an event was received (for example, a WS handshake). */
  seq: number | null;
  status: number | null;
  error: string | null;
}

/** How many owners `ownerFailures` names before it counts the rest as one. */
const OWNERS_COUNTED = 32;

/** The rejections and failures Rome answered for one owner (#3322 D12).
 *  `owner` is the name the request's URL gave, such as `slack_app` or
 *  `apps/connector`. It is null for the mailbox's URL with no name, for a URL
 *  whose name Rome cannot read, and for every owner past the first
 *  `OWNERS_COUNTED`. */
export interface RelayOwnerFailures {
  owner: string | null;
  /** Requests Rome refused: the mailbox deletes each. */
  rejected: number;
  /** Failed tries: the mailbox sends the request again, up to its limit, so
   *  one request can count several times. */
  failed: number;
  /** The latest of them, with when Rome answered it. */
  last: RelayFailure & { at: number };
}

/** Live health of one drain connection, surfaced to the dashboard. */
export interface RelayDrainStatus {
  targetAppId: string;
  targetPath: string[];
  connected: boolean;
  lastTransportError: string | null;
  /** Epoch ms the current socket opened; null while disconnected. */
  connectedSince: number | null;
  /** Epoch ms of the next transport reconnect; null unless disconnected. */
  nextReconnectAt: number | null;
  /** Relay queue length reported by the latest `ready` frame; not a live count. */
  backlog: number | null;
  /** Epoch ms of the last event an app handler processed (2xx → acked). */
  lastEventAt: number | null;
  /**
   * Events processed (2xx → acked) over this connection's lifetime. Resets on
   * reload()/restart — a flow indicator for the health widget, not an audit log.
   */
  deliveredCount: number;
  /** A bounded retry currently waiting to re-deliver this same event. */
  retry: {
    seq: number;
    nextAttemptAt: number;
  } | null;
  /** Latest non-2xx or thrown delivery, including terminal drops. */
  lastDeliveryFailure: RelayFailure | null;
  /** The rejections and failures Rome answered, per owner, since this
   *  connection started. */
  ownerFailures: RelayOwnerFailures[];
}

/**
 * Maintains one persistent WebSocket per configured drain to the webhook relay,
 * replaying buffered + live webhooks into local app handlers.
 *
 * The relay buffers while we are offline and replays every un-acked event in
 * `seq` order on each (re)connect, so this client only has to: deliver in order,
 * ack on success, and reconnect on drop. Delivery is at-least-once — the target
 * handler must be idempotent (the connector handler dedupes on `webhook-id`).
 */
export class RelayDrainer {
  private readonly connections: DrainConnection[] = [];
  private stopped = false;
  private disconnecting?: Promise<void>;
  private reloadVersion = 0;

  constructor(
    private drains: RelayDrain[],
    private readonly deliver: DeliverFn,
    private readonly timing: DrainTiming = DEFAULT_DRAIN_TIMING,
  ) {}

  start(): void {
    if (this.stopped) return;
    if (this.connections.length > 0) {
      // Already started; starting again would open a second socket per drain and
      // double every delivery. Callers that want to re-point the drainer use
      // reload(), which stops the existing connections first.
      log.warn("relay drainer already started; ignoring duplicate start()");
      return;
    }
    for (const drain of this.drains) {
      const conn = new DrainConnection(drain, this.deliver, this.timing);
      this.connections.push(conn);
      conn.start();
    }
  }

  /**
   * Tear down the current connections and reconnect from a new drain list.
   * Backs the runtime settings UI: when the guardian saves or clears relay
   * credentials, the live connection is rebuilt without a process restart
   * (mirrors `ChannelManager.reload`). Passing `[]` fully disconnects.
   */
  async reload(drains: RelayDrain[]): Promise<void> {
    if (this.stopped) return;
    // Overlapping reloads share the disconnect. Only the newest may reconnect.
    const version = ++this.reloadVersion;
    await this.disconnect();
    if (this.stopped || version !== this.reloadVersion) return;
    this.drains = drains;
    this.start();
  }

  /** Per-connection health for the dashboard. Empty when not configured. */
  getStatus(): RelayDrainStatus[] {
    return this.connections.map((conn) => conn.status());
  }

  /** Terminal shutdown. A pending reload must never reopen webhook intake. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.disconnect();
  }

  private disconnect(): Promise<void> {
    this.disconnecting ??= Promise.all(this.connections.map((conn) => conn.stop()))
      .then(() => {
        this.connections.length = 0;
      })
      .finally(() => {
        this.disconnecting = undefined;
      });
    return this.disconnecting;
  }
}

class DrainConnection {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoffMs: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  // Arms on open, fires after timing.stableResetMs: only then has the
  // connection proven stable enough to earn a backoff reset.
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  // A retrying event deliberately holds this queue. The relay prunes every
  // row <= the acked seq, so no later event may overtake a failed one.
  private queue: Promise<void> = Promise.resolve();
  private deliveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private deliveryRetryWaiter: ((completed: boolean) => void) | null = null;
  // Surfaced to the dashboard via RelayDrainer.getStatus().
  private connected = false;
  private lastTransportError: string | null = null;
  private connectedSince: number | null = null;
  private nextReconnectAt: number | null = null;
  private backlog: number | null = null;
  private lastEventAt: number | null = null;
  private deliveredCount = 0;
  // One un-acked event owns the queue. Keeping its retry budget independent of
  // the WebSocket makes a transport flap unable to reset bounded retries.
  private delivery: {
    seq: number;
    attempts: number;
    retryAt: number | null;
    deadline: number;
  } | null = null;
  private lastDeliveryFailure: RelayDrainStatus["lastDeliveryFailure"] = null;
  private readonly ownerFailures = new Map<string | null, RelayOwnerFailures>();
  // Requests with their handler, so stop() lets each answer before it closes.
  private readonly answering = new Set<Promise<void>>();
  // When each request on the bare URL first arrived, by its id.
  private readonly bareFirstSeen = new Map<number, number>();

  constructor(
    private readonly drain: RelayDrain,
    private readonly deliver: DeliverFn,
    private readonly timing: DrainTiming,
  ) {
    this.backoffMs = timing.initialBackoffMs;
  }

  start(): void {
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    // Let a delivery that is already in flight finish and ack on the still-open
    // socket. Retry waits are cancelled above, so shutdown never waits through
    // a retry budget.
    // A request still with its handler after one attempt's time is left
    // unanswered: the relay sends it again.
    await Promise.all([
      this.queue.catch(() => {}),
      Promise.race([
        Promise.all(this.answering),
        new Promise((resolve) => setTimeout(resolve, DELIVERY_ATTEMPT_TIMEOUT_MS).unref()),
      ]),
    ]);
    this.connected = false;
    this.connectedSince = null;
    try {
      this.ws?.close(1000);
    } catch {
      // already closing
    }
    this.ws = null;
  }

  status(): RelayDrainStatus {
    return {
      targetAppId: this.drain.targetAppId,
      targetPath: this.drain.targetPath,
      connected: this.connected,
      lastTransportError: this.lastTransportError,
      connectedSince: this.connectedSince,
      nextReconnectAt: this.nextReconnectAt,
      backlog: this.backlog,
      lastEventAt: this.lastEventAt,
      deliveredCount: this.deliveredCount,
      retry:
        this.delivery?.retryAt != null
          ? { seq: this.delivery.seq, nextAttemptAt: this.delivery.retryAt }
          : null,
      lastDeliveryFailure: this.lastDeliveryFailure,
      ownerFailures: [...this.ownerFailures.values()],
    };
  }

  private connect(): void {
    if (this.stopped) return;
    this.nextReconnectAt = null;
    // The relay accepts the drain key on the Authorization header only, and a
    // connect URL is a bare `/c/{mailboxId}` — the worker reads nothing off the
    // query. Strip any query (e.g. a stale `?t=` credential) and `user:pass@`
    // userinfo a pasted connectUrl may carry, so no secret ever lands in
    // Cloudflare access logs or rides the handshake as Basic auth; this mirrors
    // sanitizeDrainUrl, so the persisted and dialed URLs agree.
    const url = new URL(this.drain.connectUrl);
    url.search = "";
    url.username = "";
    url.password = "";
    const ws = new WebSocket(url.toString(), {
      // Answer each request by its id (design issue #3322, D10). A relay that
      // predates it ignores the header and sends events to acknowledge.
      headers: { Authorization: `Bearer ${this.drain.drainKey}`, [PROTOCOL_HEADER]: "answers" },
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.connectedSince = Date.now();
      this.lastTransportError = null;
      this.startPing(ws);
      // Deliberately NOT resetting backoff here — see DrainTiming.stableResetMs.
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        this.backoffMs = this.timing.initialBackoffMs;
      }, this.timing.stableResetMs);
      log.info("relay drain connected", { target: this.drain.targetAppId });
    });
    ws.on("message", (data: RawData) => this.receive(data.toString(), ws));
    ws.on("error", (err: Error) => {
      if (this.ws !== ws) return;
      this.lastTransportError = err.message;
      log.warn("relay drain socket error", { target: this.drain.targetAppId, error: err.message });
    });
    // The relay refused the upgrade with a plain HTTP response (`ws` then emits
    // neither `open` nor `close`). A 429 carries Retry-After from the relay's
    // connect rate limit — honor it exactly instead of retrying on our own
    // schedule; everything else falls back to normal backoff.
    ws.on("unexpected-response", (_req, res) => {
      if (this.ws !== ws) return;
      this.lastTransportError = `relay refused connect: HTTP ${res.statusCode}`;
      log.warn("relay drain connect refused", {
        target: this.drain.targetAppId,
        status: res.statusCode,
      });
      res.resume(); // drain and free the response stream
      // terminate() below fires a spurious "closed before connection
      // established" error; swallow it so lastTransportError keeps the status.
      ws.removeAllListeners("error");
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {
        // handshake socket already gone
      }
      if (this.ws === ws) this.ws = null;
      const retryAfterSec =
        res.statusCode === 429 ? Number(res.headers["retry-after"]) : Number.NaN;
      const minDelayMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
      if (!this.stopped) this.scheduleReconnect(minDelayMs);
    });
    ws.on("close", (code: number, reason: Buffer) => {
      if (this.ws !== ws) return;
      log.info("relay drain closed", {
        target: this.drain.targetAppId,
        code,
        reason: reason.toString(),
        connectedForMs: this.connectedSince === null ? null : Date.now() - this.connectedSince,
      });
      this.connected = false;
      this.connectedSince = null;
      this.stopPing();
      this.stopStableTimer();
      this.ws = null;
      // An un-acked event will replay on the new socket. Never let an old
      // in-memory retry ack it after that new connection is established.
      this.cancelDeliveryWaits(true);
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  /** Answers a request at once, beside the others in flight: the relay sends
   *  one per path at a time, so each path keeps its order. Queues anything
   *  else behind the frames before it. */
  private receive(raw: string, source: WebSocket): void {
    let frame: ServerFrame | null = null;
    try {
      frame = JSON.parse(raw) as ServerFrame;
    } catch {
      // not JSON: left to the queue, which ignores it
    }
    if (frame?.type === "request") {
      const answering = this.answerRequest(frame, source)
        .catch((err) =>
          log.error("relay drain request handler crashed", {
            target: this.drain.targetAppId,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
        .finally(() => this.answering.delete(answering));
      this.answering.add(answering);
      return;
    }
    this.enqueue(raw, source);
  }

  /** Hands one request to its handler and answers the relay by its id. A
   *  handler that throws or outlasts REQUEST_TIMEOUT_MS is answered failed. */
  private async answerRequest(
    frame: Extract<ServerFrame, { type: "request" }>,
    source: WebSocket,
  ): Promise<void> {
    if (this.stopped || this.ws !== source) return;
    const event: DrainEvent = {
      seq: frame.id,
      method: frame.method,
      headers: frame.headers,
      body: frame.body != null ? Buffer.from(frame.body, "base64") : null,
      path: frame.path,
    };
    // A request on the bare URL is delivered until its deadline, each attempt
    // no longer than DELIVERY_ATTEMPT_TIMEOUT_MS, and dropped there.
    const deadline = destinationOf(frame.path).to === "bare" ? this.bareDeadline(frame.id) : null;
    let status: number | null = null;
    let error: string | null = null;
    let outcome: RequestOutcome = "failed";
    // Set when the request ran out of its budget: a timer may fire a moment
    // before the clock reads the deadline, so the timeout itself says so.
    let budgetSpent = deadline !== null && Date.now() >= deadline;
    if (!budgetSpent) {
      const startedAt = Date.now();
      const timeoutMs =
        deadline === null
          ? REQUEST_TIMEOUT_MS
          : Math.min(DELIVERY_ATTEMPT_TIMEOUT_MS, deadline - startedAt);
      const endsAtDeadline = deadline !== null && timeoutMs === deadline - startedAt;
      try {
        status = (await withTimeout((signal) => this.deliver(this.drain, event, signal), timeoutMs))
          .status;
        outcome = answerOfStatus(status);
      } catch (err) {
        if (status === null) error = err instanceof Error ? err.message : String(err);
        if (err instanceof AttemptTimedOut && endsAtDeadline) budgetSpent = true;
      }
    }
    const handlerFailed = outcome === "failed" || outcome === "rejected";
    if (deadline !== null && outcome !== "taken" && outcome !== "rejected") {
      if (budgetSpent || Date.now() >= deadline) {
        error ??= "dropped: delivery budget spent";
        outcome = "rejected";
      } else {
        // Within its budget a failure is tried again on the old schedule, not
        // counted toward the relay's five.
        outcome = "not_yet";
      }
    }
    if (deadline !== null && (outcome === "taken" || outcome === "rejected")) {
      this.bareFirstSeen.delete(frame.id);
    }
    if (outcome === "taken") {
      this.deliveredCount += 1;
      this.lastEventAt = Date.now();
    } else if (handlerFailed || outcome !== "not_yet") {
      this.lastDeliveryFailure = { seq: frame.id, status, error };
      log.warn("relay drain request not taken", {
        target: this.drain.targetAppId,
        id: frame.id,
        outcome,
        status,
        error,
      });
    }
    const sent = this.send({ type: "answer", id: frame.id, outcome }, source);
    // An answer the mailbox never got changes nothing there, so it is not counted.
    if (sent && (outcome === "rejected" || outcome === "failed")) {
      this.countOwnerFailure(frame.path, outcome, { seq: frame.id, status, error });
    }
  }

  private countOwnerFailure(
    path: string,
    outcome: "rejected" | "failed",
    failure: RelayFailure,
  ): void {
    const destination = destinationOf(path);
    const named = destination.to === "owner" ? destination.owner : null;
    // The name comes from whoever posted, so past the first few owners every
    // new name counts as no name.
    const owner =
      this.ownerFailures.has(named) || this.ownerFailures.size < OWNERS_COUNTED ? named : null;
    const counts = this.ownerFailures.get(owner) ?? {
      owner,
      rejected: 0,
      failed: 0,
      last: { ...failure, at: 0 },
    };
    counts[outcome] += 1;
    counts.last = { ...failure, at: Date.now() };
    this.ownerFailures.set(owner, counts);
  }

  /** When a request on the bare URL is dropped: its budget after it first
   *  arrived, so it cannot hold every service behind it for longer. */
  private bareDeadline(id: number): number {
    const now = Date.now();
    for (const [seen, at] of this.bareFirstSeen) {
      // The relay drops a request a day after it first sent it.
      if (now - at > 24 * 60 * 60_000) this.bareFirstSeen.delete(seen);
    }
    const firstSeen = this.bareFirstSeen.get(id) ?? now;
    this.bareFirstSeen.set(id, firstSeen);
    return firstSeen + (this.timing.bareBudgetMs ?? DELIVERY_BUDGET_MS);
  }

  private enqueue(raw: string, source: WebSocket): void {
    this.queue = this.queue
      .then(() => this.handleFrame(raw, source))
      .catch((err) =>
        log.error("relay drain frame handler crashed", {
          target: this.drain.targetAppId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  }

  private async handleFrame(raw: string, source: WebSocket): Promise<void> {
    // A backlog enqueued from an old socket can still be sitting in `queue` when
    // the guardian disconnects, reloads, or reconnects. Never replay it into the
    // new socket generation.
    if (this.stopped || this.ws !== source) return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(raw) as ServerFrame;
    } catch {
      return; // ignore non-JSON frames
    }
    if (frame.type === "ready") {
      this.backlog = frame.backlog;
      log.info("relay drain ready", { target: this.drain.targetAppId, backlog: frame.backlog });
      return;
    }
    if (frame.type !== "event") return; // unknown frame type

    const event: DrainEvent = {
      seq: frame.seq,
      method: frame.method,
      headers: frame.headers,
      body: frame.body != null ? Buffer.from(frame.body, "base64") : null,
      path: frame.path,
    };
    // A later frame queued behind a delivery on a closing socket waits for the
    // replay; the relay resends from the lowest un-acked event.
    if (this.delivery && this.delivery.seq !== event.seq) return;
    await this.deliverWithRetries(event, source);
  }

  private async deliverWithRetries(event: DrainEvent, source: WebSocket): Promise<void> {
    const delivery =
      this.delivery?.seq === event.seq
        ? this.delivery
        : { seq: event.seq, attempts: 0, retryAt: null, deadline: Date.now() + DELIVERY_BUDGET_MS };
    this.delivery = delivery;

    if (delivery.retryAt != null) {
      const remainingDelayMs = Math.max(0, delivery.retryAt - Date.now());
      if (remainingDelayMs > 0) {
        const completed = await this.waitForDeliveryRetry(remainingDelayMs);
        if (!completed || this.stopped || !this.isCurrentSocket(source)) return;
      }
      delivery.retryAt = null;
    }

    while (!this.stopped && this.isCurrentSocket(source)) {
      // A reconnect can outlast the budget; the replayed event is then dropped.
      if (delivery.attempts > 0 && Date.now() >= delivery.deadline) {
        this.drop(event.seq, delivery.attempts, source);
        return;
      }
      delivery.attempts += 1;
      let status: number | null = null;
      let error: string | null = null;
      let retryAfter: string | null | undefined;

      try {
        const timeoutMs = Math.max(
          0,
          Math.min(DELIVERY_ATTEMPT_TIMEOUT_MS, delivery.deadline - Date.now()),
        );
        const result = await withTimeout(
          (signal) => this.deliver(this.drain, event, signal),
          timeoutMs,
        );
        status = result.status;
        retryAfter = result.retryAfter;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      if (status !== null && status >= 200 && status < 300) {
        this.deliveredCount += 1;
        this.lastEventAt = Date.now();
        this.delivery = null;
        this.ack(event.seq, source);
        return;
      }

      const now = Date.now();
      this.lastDeliveryFailure = { seq: event.seq, status, error };

      if (status !== null && status >= 400 && status < 500 && !RETRYABLE_4XX.has(status)) {
        // Terminal client error (e.g. 401 bad signature). Ack to drop it,
        // otherwise the same poison event blocks every later seq forever.
        this.delivery = null;
        log.warn("relay drain delivery rejected (terminal) — dropping", {
          target: this.drain.targetAppId,
          seq: event.seq,
          status,
        });
        this.ack(event.seq, source);
        return;
      }

      // A delivery already in flight is allowed to finish during stop(), but it
      // must not start a new retry after shutdown/reload begins.
      if (this.stopped || !this.isCurrentSocket(source)) return;

      const retryIndex = delivery.attempts - 1;
      const retryDelay = DELIVERY_RETRY_DELAYS_MS[retryIndex];
      const delayMs =
        retryDelay === undefined ? null : Math.max(retryDelay, retryAfterMs(retryAfter));
      // A wait that reaches the deadline could only end in a drop, so drop now.
      if (delayMs === null || now + delayMs >= delivery.deadline) {
        this.drop(event.seq, delivery.attempts, source, { status, error });
        return;
      }

      delivery.retryAt = now + delayMs;
      log.warn("relay drain delivery retry scheduled", {
        target: this.drain.targetAppId,
        seq: event.seq,
        attempt: retryIndex + 1,
        status,
        error,
        delayMs,
      });
      const completed = await this.waitForDeliveryRetry(delayMs);
      if (!completed || this.stopped || !this.isCurrentSocket(source)) return;
      delivery.retryAt = null;
    }
  }

  /** The budget is spent: ack to drop the event so later events keep flowing. */
  private drop(
    seq: number,
    attempts: number,
    source: WebSocket,
    last: { status: number | null; error: string | null } = { status: null, error: null },
  ): void {
    this.delivery = null;
    log.error("relay drain delivery dropped after its retries", {
      target: this.drain.targetAppId,
      seq,
      attempts,
      ...last,
    });
    this.ack(seq, source);
  }

  private isCurrentSocket(source: WebSocket): boolean {
    return this.ws === source && source.readyState === WebSocket.OPEN;
  }

  private ack(seq: number, source: WebSocket): void {
    this.send({ type: "ack", seq }, source);
  }

  /** Whether the frame went out on `source`, the socket still current. */
  private send(frame: ClientFrame, source: WebSocket): boolean {
    if (!this.isCurrentSocket(source)) return false;
    try {
      source.send(JSON.stringify(frame));
      return true;
    } catch {
      // Socket gone: the relay sends what is unanswered again on the next
      // connect.
      return false;
    }
  }

  private waitForDeliveryRetry(delayMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (completed: boolean) => {
        if (timer) clearTimeout(timer);
        if (this.deliveryRetryTimer === timer) this.deliveryRetryTimer = null;
        if (this.deliveryRetryWaiter === finish) this.deliveryRetryWaiter = null;
        resolve(completed);
      };
      this.deliveryRetryWaiter = finish;
      timer = setTimeout(() => finish(true), delayMs);
      this.deliveryRetryTimer = timer;
    });
  }

  private cancelDeliveryWaits(preserveDeliveryState = false): void {
    this.deliveryRetryWaiter?.(false);
    if (!preserveDeliveryState) this.delivery = null;
  }

  private scheduleReconnect(minDelayMs?: number): void {
    if (this.stopped || this.reconnectTimer) return;
    // Equal jitter (half fixed, half random): decorrelates a fleet reconnecting
    // after a relay deploy without collapsing the lower bound to zero, so the
    // schedule stays testable and a storm can never tighten below base/2.
    const base = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.timing.maxBackoffMs);
    const localDelay = base / 2 + Math.random() * (base / 2);
    // A server Retry-After is a FLOOR, never a shortcut: repeated 429s must not
    // pull an escalated local backoff down to the header value (which would pin
    // every rejected client to the same cadence and re-create the storm this
    // backoff exists to prevent). While the floor binds, stretch it by up to
    // 25% so rejected clients still decorrelate.
    const delay =
      minDelayMs === undefined
        ? localDelay
        : Math.max(minDelayMs * (1 + Math.random() * 0.25), localDelay);
    this.nextReconnectAt = Date.now() + delay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startPing(ws: WebSocket): void {
    this.stopPing();
    let awaitingPong = false;
    ws.on("pong", () => {
      awaitingPong = false;
    });
    this.pingTimer = setInterval(() => {
      if (awaitingPong) {
        log.warn("relay drain missed a heartbeat; dropping the socket", {
          target: this.drain.targetAppId,
        });
        // terminate() emits close, which schedules the reconnect.
        ws.terminate();
        return;
      }
      awaitingPong = true;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private stopStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopPing();
    this.stopStableTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.nextReconnectAt = null;
    this.cancelDeliveryWaits();
  }
}

function retryAfterMs(value: string | null | undefined): number {
  if (!value) return 0;
  const seconds = Number(value);
  // The budget bounds every wait, so a Retry-After past it just ends the
  // delivery; no clamp to Node's timer maximum is needed.
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 0;
}

class AttemptTimedOut extends Error {
  constructor(ms: number) {
    super(`delivery timed out after ${ms} ms`);
  }
}

/** Rejects and aborts `work`'s signal when it takes longer than `ms`. */
function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new AttemptTimedOut(ms);
      controller.abort(error);
      reject(error);
    }, ms);
  });
  // Started inside a promise so a synchronous throw still settles the race and
  // clears the timer.
  const attempt = Promise.resolve().then(() => work(controller.signal));
  return Promise.race([attempt, timeout]).finally(() => clearTimeout(timer));
}
