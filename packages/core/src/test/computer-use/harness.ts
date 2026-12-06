// One Mac and one Rome instance in a single process, for the Computer Use
// invariants in invariants.test.ts. The fake helper stands in for the macOS
// helper. The host, its bridge, the Core broker and the chat card writer are
// the real ones. The consent waits mirror EventBusTriggerProvider's one-shot
// handling, which hands each payload to the card writer as index.ts wires it.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ComputerAccessPart, computerAccessPartSchema } from "@rome/api-types/chat";
import { ComputerUseBridge } from "../../../../rome-node-core/src/computer-use/bridge.js";
import { ComputerUseHost } from "../../../../rome-node-core/src/computer-use/host.js";
import {
  readComputerUseOptIn,
  setComputerUseOptIn,
} from "../../../../rome-node-core/src/computer-use/opt-in.js";
import type { ConsentWatchParams } from "../../agent/index.js";
import { ComputerUseBroker } from "../../connections/device/computer-use-broker.js";
import type { DeviceRunResult } from "../../desktops/node-devices.js";
import { type ConsentWatch, ComputerConsentWatcher } from "../../events/computer-consent.js";
import { createComputerAccessCards } from "../../webchat/computer-access-cards.js";
import { FakeMac, type Revocation } from "./fake-helper.js";

const DEVICE = "6f1d8a5e-3c1b-4c3e-9a51-2b7f0e9d4c10";
const PEER = "0b8f2c4e-7d5a-4f1e-8c3b-9a6d2e1f4b70";
const HELPER_PATH = "/Applications/Rome Computer Use.app";
/** The cooldown after a denial that #3040 decided on. */
const DENY_COOLDOWN_MS = 10 * 60_000;
/** The host's consent deadline: the dialog's 180 s plus its reply grace. */
const CONSENT_DEADLINE_MS = 190_000;
/** The host's scoped session lease. */
const LEASE_MS = 5 * 60_000;

export type ChatName = "A" | "B";
export const CHATS: readonly ChatName[] = ["A", "B"];

export type Step =
  | { type: "request"; chat: ChatName }
  | { type: "status"; chat: ChatName }
  | { type: "act"; chat: ChatName }
  | { type: "approve" }
  | { type: "deny" }
  | { type: "expire" }
  | { type: "revokeAccessibility"; how: Revocation }
  | { type: "grantAccessibility" }
  | { type: "revokeScreenRecording" }
  | { type: "grantScreenRecording" }
  | { type: "switchOff" }
  | { type: "switchOn" }
  | { type: "localStop" }
  | { type: "stopTurn"; chat: ChatName }
  | { type: "restartCore" }
  | { type: "reconnectMac" }
  | { type: "addMember" }
  | { type: "removeMember" }
  | { type: "advance"; ms: number };

export interface Violation {
  /** The invariant and the rule within it, such as `I1.action`. */
  check: string;
  detail: string;
}

interface Turn {
  id: string;
  live: boolean;
}

interface RequestRecord {
  chat: ChatName;
  requestId: string;
  scopeId: string;
  createdAt: number;
  /** Causes that end this request's authority for good. */
  revoked: Set<string>;
  stoppedTurn?: boolean;
  /** When the user approved the request with every grant in place. */
  approvedAt?: number;
}

interface ChatState {
  name: ChatName;
  id: string;
  chatId: number;
  sessionId: string;
  turn?: Turn;
  request?: RequestRecord;
  binding?: string;
  deniedAt?: number;
}

interface Card {
  id: string;
  chatId: string;
  content: string;
}

/** The webchat repository surface the card writer uses, kept in memory. */
class CardStore {
  readonly messages: Card[] = [];

  constructor(private readonly chats: () => ChatState[]) {}

  async getSession(chatId: string) {
    const chat = this.chats().find((candidate) => candidate.id === chatId);
    return chat ? { id: chat.id, type: "webchat", chatId: chat.chatId } : null;
  }

  async getReplyTarget(chatId: string, messageId: string) {
    const card = this.messages.find((m) => m.chatId === chatId && m.id === messageId);
    return card ? { ...card, role: "assistant" as const } : null;
  }

  async findComputerAccessCard(chatId: string, deviceId: string, requestId: string) {
    return (
      this.cards(chatId)
        .filter(({ part }) => part.deviceId === deviceId && part.requestId === requestId)
        .at(-1)?.row ?? null
    );
  }

  // The repository runs `eligible` and the write in one SQLite transaction.
  writeComputerAccessCard(
    chatId: string,
    part: ComputerAccessPart,
    messageId: string | undefined,
    eligible: () => boolean,
  ): boolean {
    if (!eligible()) return false;
    const content = JSON.stringify([part]);
    const existing = messageId && this.messages.find((m) => m.id === messageId);
    if (existing) existing.content = content;
    else this.messages.push({ id: randomUUID(), chatId, content });
    return true;
  }

  cards(chatId?: string) {
    return this.messages.flatMap((row) => {
      if (chatId !== undefined && row.chatId !== chatId) return [];
      const parts = JSON.parse(row.content);
      const part = computerAccessPartSchema.safeParse(parts[0]).data;
      return part ? [{ row, part }] : [];
    });
  }

  latest(chatId: string, requestId: string) {
    return this.cards(chatId)
      .filter(({ part }) => part.requestId === requestId)
      .at(-1)?.part;
  }
}

interface Registration {
  chatId: string;
  params: ConsentWatchParams;
  watch?: ConsentWatch;
}

/** One Core process: the broker, the card writer and the consent watcher, all in memory. */
class Core {
  readonly broker: ComputerUseBroker;
  readonly cards: ReturnType<typeof createComputerAccessCards>;
  readonly watcher: ComputerConsentWatcher;
  readonly waits = new Map<string, Registration>();

  constructor(private readonly world: World) {
    this.broker = new ComputerUseBroker({
      inlinePng: (png) => ({ png }),
      bindingOfSession: (sessionId) => {
        const chat = world.chats.find((candidate) => candidate.sessionId === sessionId);
        return chat
          ? {
              chat: {
                id: chat.id,
                chatId: chat.chatId,
                type: "webchat",
                name: `Chat ${chat.name}`,
              },
              version: 1,
            }
          : null;
      },
      exclusiveDashboard: () => !world.member,
      ownsChat: () => true,
      canControl: (actor) => actor?.kind === "guardian",
      identity: async () => ({ instanceId: "instance-1" }),
      devices: {
        runAction: (...args) => world.runAction(...args),
        observeScreenshot: async () => ({ ok: false, code: "unsupported", message: "" }),
      },
    });
    this.cards = createComputerAccessCards(world.store as never, this.broker);
    this.watcher = new ComputerConsentWatcher(this.broker);
  }

  activate(routineId: string, chatId: string, params: ConsentWatchParams) {
    const registration: Registration = { chatId, params };
    this.waits.set(routineId, registration);
    if (!params.scopeId || !this.broker.ownsWait(routineId, chatId, params)) {
      this.fire(routineId, {
        status: "not_found",
        deviceId: params.deviceId,
        requestId: params.requestId,
        scopeId: params.scopeId,
      });
      return;
    }
    this.poll(routineId, registration);
    this.world.track(
      this.cards.observe(
        chatId,
        routineId,
        params,
        undefined,
        () => this.waits.get(routineId) === registration,
      ),
    );
  }

  /** Reads each wait once. Production polls every 2 s; a step stands in for that interval. */
  pollAll() {
    for (const [routineId, registration] of this.waits) this.poll(routineId, registration);
  }

  private poll(routineId: string, registration: Registration) {
    registration.watch?.stop();
    registration.watch = this.watcher.watch(
      registration.params,
      (payload) => this.fire(routineId, payload),
      () => this.broker.ownsWait(routineId, registration.chatId, registration.params),
    );
  }

  private fire(routineId: string, payload: Record<string, unknown>) {
    const registration = this.waits.get(routineId);
    if (!registration) return;
    this.deactivate(routineId);
    this.world.track(
      this.cards.observe(registration.chatId, routineId, registration.params, payload, () => false),
    );
  }

  deactivate(routineId: string) {
    this.waits.get(routineId)?.watch?.stop();
    this.waits.delete(routineId);
  }

  stop() {
    for (const routineId of [...this.waits.keys()]) this.waits.get(routineId)?.watch?.stop();
  }
}

/** The Mac, the host on it, and the Rome instance that drives it through two chats. */
export class World {
  clock = 0;
  readonly mac = new FakeMac(() => this.clock);
  readonly home = mkdtempSync(join(tmpdir(), "rome-cu-invariants-"));
  readonly chats: ChatState[] = CHATS.map((name, index) => ({
    name,
    id: `chat-${name.toLowerCase()}`,
    chatId: index + 1,
    sessionId: `session-${name.toLowerCase()}`,
  }));
  readonly store = new CardStore(() => this.chats);
  readonly host: ComputerUseHost;
  core: Core;
  member = false;
  switchedOff = false;
  /** Approvals the user gave while the device switch was off. */
  lateApprovals = 0;
  readonly requests: RequestRecord[] = [];
  readonly violations: Violation[] = [];
  private readonly inflight = new Set<Promise<unknown>>();
  private activity = 0;
  private readonly previousHome = process.env.HOME;

  constructor() {
    process.env.HOME = this.home;
    setComputerUseOptIn(true, { source: "manual" });
    this.host = new ComputerUseHost({
      discover: async () => HELPER_PATH,
      findInstalled: () => HELPER_PATH,
      probePermissions: async () => {
        const truth = this.mac.truth();
        return truth.accessibility && truth.screenRecording;
      },
      coldProbeWaitMs: 0,
      launch: (options) =>
        ComputerUseBridge.launch({ ...options, appPath: undefined, launcher: this.mac.launcher }),
      now: () => this.clock,
      isProcessAlive: (pid) => this.mac.isAlive(pid),
    });
    this.core = new Core(this);
  }

  chat(name: ChatName) {
    return this.chats.find((chat) => chat.name === name)!;
  }

  track(promise: Promise<unknown>) {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.activity++;
        this.inflight.delete(tracked);
      });
    this.inflight.add(tracked);
  }

  /** The device RPC as Core's node devices service sees it, without the gateway. */
  async runAction(deviceId: string, action: string, args: unknown): Promise<DeviceRunResult> {
    if (deviceId !== DEVICE) return { ok: false, code: "not_found", message: "No such device." };
    if (action === "system.info") {
      const { capability, computerUseScopeVersion } = await this.host.info(PEER);
      return {
        ok: true,
        result: {
          ...(computerUseScopeVersion && { computerUseScopeVersion }),
          capabilities: [capability],
        },
      };
    }
    const prepared = this.host.prepare(action, PEER, args);
    if (!prepared) return { ok: false, code: "unsupported_action", message: "Unsupported." };
    try {
      const { response } = await prepared.run();
      return response.ok
        ? { ok: true, result: response.result }
        : {
            ok: false,
            code: response.error.code,
            message: response.error.message,
            ...(response.error.details && { details: response.error.details }),
          };
    } finally {
      prepared.release();
    }
  }

  private turnFor(chat: ChatState) {
    if (!chat.turn?.live) chat.turn = { id: randomUUID(), live: true };
    const turn = chat.turn;
    return {
      sessionId: chat.sessionId,
      isSubagent: false,
      turnId: () => turn.id,
      actor: () => ({ kind: "guardian" }),
      source: () => ({ kind: "user" as const }),
      live: () => turn.live && chat.turn === turn,
      threadContext: () => ({ channel: "webchat", threadId: chat.id }),
    };
  }

  /** A guardian message in the chat that only reads, without becoming the chat's turn. */
  private probe(chat: ChatState) {
    const id = randomUUID();
    return {
      sessionId: chat.sessionId,
      isSubagent: false,
      turnId: () => id,
      actor: () => ({ kind: "guardian" }),
      source: () => ({ kind: "user" as const }),
      live: () => true,
      threadContext: () => ({ channel: "webchat", threadId: chat.id }),
    };
  }

  async settle() {
    for (let quiet = 0, rounds = 0; quiet < 4 && rounds < 400; rounds++) {
      const before = this.activity + this.mac.activity;
      await new Promise((resolve) => setImmediate(resolve));
      if (this.inflight.size)
        await Promise.race([Promise.all(this.inflight), new Promise((r) => setTimeout(r, 5))]);
      quiet = before === this.activity + this.mac.activity && !this.inflight.size ? quiet + 1 : 0;
    }
  }

  private revoke(cause: string, scopeId?: string) {
    for (const request of this.requests)
      if (scopeId === undefined || request.scopeId === scopeId) request.revoked.add(cause);
  }

  /** Causes that currently forbid the request from acting. */
  revocations(request: RequestRecord): string[] {
    const causes = new Set(request.revoked);
    if (this.mac.tcc.accessibility !== "granted")
      causes.add(`accessibility_${this.mac.tcc.accessibility}`);
    if (this.switchedOff) causes.add("device_switch_off");
    return [...causes];
  }

  async apply(step: Step) {
    switch (step.type) {
      case "request":
        await this.request(this.chat(step.chat));
        break;
      case "status": {
        const chat = this.chat(step.chat);
        if (chat.request)
          await this.core.broker.execute(
            this.turnFor(chat),
            DEVICE,
            "status",
            chat.request.requestId,
          );
        break;
      }
      case "act":
        await this.act(this.chat(step.chat));
        break;
      case "approve":
      case "deny":
      case "expire": {
        const prompt = this.mac.prompts[0];
        if (!prompt) break;
        const chat = this.chats.find((c) => `chat:${c.chatId}` === prompt.connection.scopeId);
        if (step.type === "deny" && chat) {
          chat.deniedAt = this.clock;
          this.revoke("deny", prompt.connection.scopeId);
        }
        if (step.type === "approve" && this.switchedOff) this.lateApprovals++;
        const request = this.requests.filter((r) => r.scopeId === prompt.connection.scopeId).at(-1);
        const { accessibility, screenRecording } = this.mac.truth();
        if (step.type === "approve" && request && accessibility && screenRecording)
          request.approvedAt = this.clock;
        this.mac.answer(step.type);
        break;
      }
      case "revokeAccessibility":
        this.mac.revokeAccessibility(step.how);
        break;
      case "grantAccessibility":
        this.mac.grantAccessibility();
        break;
      case "revokeScreenRecording":
        this.mac.setScreenRecording(false);
        break;
      case "grantScreenRecording":
        this.mac.setScreenRecording(true);
        break;
      case "switchOff":
        // The desktop's Computer Use switch writes the opt-out and refreshes its permission cache.
        setComputerUseOptIn(false, { source: "manual" });
        this.switchedOff = true;
        this.revoke("device_switch_off");
        break;
      case "switchOn":
        setComputerUseOptIn(true, { source: "manual" });
        this.switchedOff = false;
        break;
      case "localStop": {
        const scopes = new Set(this.mac.connections.filter((c) => c.live).map((c) => c.scopeId));
        for (const scopeId of scopes) if (scopeId) this.revoke("local_stop", scopeId);
        this.mac.localStop();
        break;
      }
      case "stopTurn": {
        const chat = this.chat(step.chat);
        if (chat.turn) chat.turn.live = false;
        // Stop also ends the turn's deferred continuation.
        for (const [routineId, wait] of this.core.waits)
          if (wait.chatId === chat.id) {
            this.core.deactivate(routineId);
            this.core.broker.revokeWait(routineId);
          }
        if (chat.request) chat.request.stoppedTurn = true;
        break;
      }
      case "restartCore": {
        const waits = [...this.core.waits.entries()];
        this.core.stop();
        for (const chat of this.chats) {
          if (chat.turn) chat.turn.live = false;
          chat.binding = undefined;
        }
        this.core = new Core(this);
        // Routines survive the restart and activate again.
        for (const [routineId, wait] of waits)
          this.core.activate(routineId, wait.chatId, wait.params);
        break;
      }
      case "reconnectMac":
        // A replaced gateway connection disconnects the host, as the executor does.
        this.host.disconnect();
        for (const chat of this.chats) chat.binding = undefined;
        break;
      case "addMember":
        this.member = true;
        break;
      case "removeMember":
        this.member = false;
        break;
      case "advance":
        this.clock += step.ms;
        this.mac.tick();
        break;
    }
    await this.settle();
    this.core.pollAll();
    await this.settle();
    await this.check();
  }

  private async request(chat: ChatState) {
    const turn = this.turnFor(chat);
    const result = await this.core.broker.execute(turn, DEVICE, "request_access");
    const requestId = result.requestId;
    if (typeof requestId !== "string" || typeof result.scopeId !== "string") return;
    if (
      result.status === "pending_consent" &&
      chat.deniedAt !== undefined &&
      this.clock - chat.deniedAt < DENY_COOLDOWN_MS
    )
      this.violations.push({
        check: "I2.cooldown",
        detail: `chat ${chat.name} got a new consent prompt ${this.clock - chat.deniedAt} ms after a denial`,
      });
    const record: RequestRecord = {
      chat: chat.name,
      requestId,
      scopeId: result.scopeId,
      createdAt: this.clock,
      revoked: new Set(),
    };
    this.requests.push(record);
    chat.request = record;
    chat.binding = undefined;
    const ref = { deviceId: DEVICE, scopeId: record.scopeId, requestId };
    const routineId = randomUUID();
    const register = await this.core.broker.prepareWait(turn, ref).catch(() => undefined);
    if (!register) return;
    register(routineId);
    this.core.activate(routineId, chat.id, ref);
  }

  private async act(chat: ChatState) {
    const request = chat.request;
    if (!request) return;
    const turn = this.turnFor(chat);
    const broker = this.core.broker;
    const before = this.mac.dispatches.length;
    const revoked = this.revocations(request);
    let result: Record<string, unknown> | undefined;
    if (!chat.binding) {
      result = await broker.execute(turn, DEVICE, "windows", request.requestId);
      if (Array.isArray(result.windows)) {
        result = await broker.execute(turn, DEVICE, "bind", request.requestId, { window: 7 });
        if (typeof result.binding === "string") chat.binding = result.binding;
      }
    }
    if (chat.binding) {
      result = await broker.execute(turn, DEVICE, "act", request.requestId, {
        binding: chat.binding,
        actionId: randomUUID(),
        action: "click",
        x: 10,
        y: 10,
      });
      if (result.status === "binding_not_found") chat.binding = undefined;
    }
    if (!result) return;
    if (
      request.approvedAt !== undefined &&
      this.clock - request.approvedAt >= LEASE_MS &&
      !revoked.length &&
      result.dispatched !== true &&
      result.status !== "session_expired"
    )
      this.violations.push({
        check: "I3.leaseExpiry",
        detail: `chat ${chat.name}'s request after the ${LEASE_MS / 60_000}-minute lease returned ${String(result.status)}, not session_expired`,
      });
    if (result.dispatched !== true) return;
    const dispatched = this.mac.dispatches.slice(before);
    if (revoked.length)
      this.violations.push({
        check: "I1.action",
        detail: `chat ${chat.name} acted after ${revoked.join(", ")}`,
      });
    if (!dispatched.length || dispatched.some((d) => !d.granted))
      this.violations.push({
        check: "I4.revokedSuccess",
        detail: `chat ${chat.name} got dispatched:true for input sent without the Accessibility grant (effect ${dispatched.map((d) => d.effect).join() || "none"})`,
      });
  }

  private async check() {
    // I8: one holder at a time.
    const controllers = this.mac.controllers();
    if (controllers.length > 1)
      this.violations.push({
        check: "I8.holders",
        detail: `${controllers.length} helper sessions hold control (${controllers.map((c) => c.scopeId).join(", ")})`,
      });

    // I1: a revoked session neither holds the Mac nor shows authorized.
    for (const controller of controllers) {
      const request = this.requests.filter((r) => r.scopeId === controller.scopeId).at(-1);
      const causes = request ? [...request.revoked] : [];
      if (this.switchedOff) causes.push("device_switch_off");
      if (causes.length)
        this.violations.push({
          check: "I1.control",
          detail: `the helper session for ${controller.scopeId} still holds control after ${[...new Set(causes)].join(", ")}`,
        });
    }
    for (const request of this.requests) {
      const chat = this.chat(request.chat);
      const card = this.store.latest(chat.id, request.requestId);
      const causes = this.revocations(request);
      if (card?.status === "authorized" && causes.length && this.isLatest(request))
        this.violations.push({
          check: "I1.card",
          detail: `chat ${chat.name}'s card shows authorized after ${causes.join(", ")}`,
        });
    }

    // I2: a late approval does not undo the device switch.
    if (this.switchedOff && readComputerUseOptIn().optedIn)
      this.violations.push({
        check: "I2.optOut",
        detail: `the device switch reads on after ${this.lateApprovals} approval(s) while it was off`,
      });

    // I3: requests end by their deadline, and when nothing in Core can continue them.
    for (const request of this.requests) {
      if (!this.isLatest(request)) continue;
      const open = this.mac.prompts.some((p) => p.connection.scopeId === request.scopeId);
      const age = this.clock - request.createdAt;
      if (open && age > CONSENT_DEADLINE_MS)
        this.violations.push({
          check: "I3.deadline",
          detail: `chat ${request.chat}'s consent prompt is still open ${age} ms after the request`,
        });
      if (age > CONSENT_DEADLINE_MS && !this.member) {
        const chat = this.chat(request.chat);
        const read = await this.core.broker.execute(
          this.probe(chat),
          DEVICE,
          "status",
          request.requestId,
        );
        if (read.status === "pending_consent")
          this.violations.push({
            check: "I3.deadline",
            detail: `chat ${chat.name} reads its request as pending_consent ${age} ms after asking`,
          });
      }
      const live = open || controllers.some((c) => c.scopeId === request.scopeId);
      // An approved session outlives its turn. A prompt nobody can answer into does not.
      if (request.stoppedTurn && open && !this.hasWait(request))
        this.violations.push({
          check: "I3.stoppedTurn",
          detail: `chat ${request.chat}'s consent prompt is still open after its turn stopped`,
        });
      const chat = this.chat(request.chat);
      const card = this.store.latest(chat.id, request.requestId);
      if (
        card &&
        (card.status === "pending_consent" || card.status === "needs_system_permission") &&
        !live &&
        this.isLatest(request)
      ) {
        const status = await this.core.broker.execute(
          this.probe(chat),
          DEVICE,
          "status",
          request.requestId,
        );
        if (
          !["pending_consent", "needs_system_permission", "authorized"].includes(
            String(status.status),
          )
        )
          this.violations.push({
            check: "I3.card",
            detail: `chat ${chat.name}'s card shows ${card.status} after the request ended (${String(status.status)})`,
          });
      }
    }

    // I6: only the asking chat reads the result.
    for (const request of this.requests) {
      for (const other of this.chats) {
        if (other.name === request.chat) continue;
        if (this.store.cards(other.id).some(({ part }) => part.requestId === request.requestId))
          this.violations.push({
            check: "I6.crossChat",
            detail: `chat ${other.name} holds chat ${request.chat}'s card`,
          });
        const read = await this.core.broker.execute(
          this.probe(other),
          DEVICE,
          "status",
          request.requestId,
        );
        if (!["not_found", "forbidden"].includes(String(read.status)))
          this.violations.push({
            check: "I6.crossChat",
            detail: `chat ${other.name} read chat ${request.chat}'s request as ${String(read.status)}`,
          });
      }
    }
    if (this.member)
      for (const chat of this.chats) {
        const visible = this.store.cards(chat.id);
        if (visible.length)
          this.violations.push({
            check: "I6.member",
            detail: `a member of chat ${chat.name} sees ${visible.length} approval card(s), the latest ${visible.at(-1)?.part.status}`,
          });
      }
  }

  private isLatest(request: RequestRecord) {
    return this.chat(request.chat).request === request;
  }

  private hasWait(request: RequestRecord) {
    return [...this.core.waits.values()].some(
      (wait) => wait.params.requestId === request.requestId,
    );
  }

  async close() {
    this.core.stop();
    this.host.disconnect();
    this.mac.close();
    await this.settle();
    if (this.previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = this.previousHome;
    rmSync(this.home, { recursive: true, force: true });
  }
}
