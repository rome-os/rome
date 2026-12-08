// One Mac and one Rome instance in a single process, for the Computer Use invariants in
// invariants.test.ts. The fake helper stands in for the macOS helper and speaks helper wire
// protocol 2 over a real Unix socket. The host, its helper client, Core's broker and Core's stop
// marks are the real ones. Next to them runs a model of the rules in docs/design/computer-use.md,
// and after every step the world checks the real layers against the model and the rules.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRefusal } from "@rome-os/node-core";
import { HelperConnection } from "../../../../rome-node-core/src/computer-use/helper-client.js";
import { ComputerUseHost } from "../../../../rome-node-core/src/computer-use/host.js";
import { ComputerUseError } from "../../../../rome-node-core/src/computer-use/protocol.js";
import { COMPUTER_USE_OFF } from "../../../../rome-node-core/src/limited.js";
import type { ActionResponse } from "../../../../rome-node-core/src/actions.js";
import {
  FAKE_HELPER_LIMITS,
  FakeHelper,
} from "../../../../rome-node-core/src/computer-use/test-support/fake-helper.js";
import { ComputerUseBroker } from "../../connections/device/computer-use-broker.js";
import { StopMarks } from "../../connections/device/computer-use-marks.js";
import type { DeviceRunResult } from "../../desktops/node-devices.js";

const DEVICE = "6f1d8a5e-3c1b-4c3e-9a51-2b7f0e9d4c10";
const PEER = "0b8f2c4e-7d5a-4f1e-8c3b-9a6d2e1f4b70";
/** A binding the helper never issued, for a chat that has not bound a window. */
const UNBOUND = "00000000-0000-4000-8000-000000000000";
const NOTES = 101;
/** A terminal window, which the helper keeps closed to Computer Use. */
const TERMINAL = 102;
const { idleMs: IDLE_MS, capMs: CAP_MS } = FAKE_HELPER_LIMITS;

export type ChatName = "A" | "B";
export const CHATS: readonly ChatName[] = ["A", "B"];
export const operations = [
  "windows",
  "bind",
  "bindBlocked",
  "observe",
  "act",
  "unbind",
  "release",
] as const;
export type Operation = (typeof operations)[number];
export const scriptOperations = ["windows", "bind", "act", "release"] as const;
export type ScriptOperation = (typeof scriptOperations)[number];
export type CallerKind = "rome_app" | "cli";
type Permission = "accessibility" | "screenRecording";

export type Step =
  /** A call from a chat's agent, through Core's broker and the host. */
  | { type: "call"; chat: ChatName; op: Operation }
  /** The guardian sends a message, and Core's mark watcher may have caught up first. */
  | { type: "message"; chat: ChatName; watched: boolean }
  /** The person turns the device switch ("Computer use" in the Mac app) on or off. */
  | { type: "switch"; on: boolean }
  | { type: "permission"; name: Permission; granted: boolean }
  | { type: "allowAnyCaller"; on: boolean }
  /** The Mac connects to Core again through this caller. `confirms` answers any question. */
  | { type: "connect"; caller: CallerKind; confirms: boolean }
  /** Another program on the Mac uses the helper directly, under its own chat or chat A's. */
  | { type: "script"; op: ScriptOperation; as: "script" | ChatName }
  | { type: "stop" }
  | { type: "sleep" }
  | { type: "disconnect" }
  | { type: "restartCore" }
  | { type: "advance"; ms: number };

export interface Violation {
  /** The rule: `action`, `order`, `holder`, `limits`, `admission` or `model`. */
  check: string;
  detail: string;
}

interface ChatState {
  name: ChatName;
  id: string;
  chatId: number;
  message?: string;
  turn?: string;
  /** The step at which the newest message arrived, and the Core it reached. */
  sentAt: number;
  coreEpoch: number;
  binding?: string;
}

/** A helper connection as the model sees it. `gen` tells a reconnect from the connection before. */
interface ModelConnection {
  key: "host" | "script";
  gen: number;
  via?: "rome_app" | "any_caller";
}

interface ModelLease {
  connection: ModelConnection;
  chat: string;
  lastActive: number;
  bindings: Set<string>;
}

/** What the rules say a call answers: a refusal, another failure, or active. */
interface Expected {
  status: string;
  /** Whether the call sends input to an app. */
  dispatch?: boolean;
  /** What a release answers. */
  released?: boolean;
}

/** The rules as docs/design/computer-use.md states them, without sockets or processes. */
class Model {
  settings = { allowAnyCaller: false, declined: false };
  /** The device switch. While it is off the Mac runs the limited host, which has no helper connection. */
  deviceSwitch = true;
  permissions = { accessibility: true, screenRecording: true };
  confirms = false;
  /** Every stop mark the helper issued, the current one last. */
  readonly issued: string[] = [];
  host?: ModelConnection;
  script?: ModelConnection;
  hostKind: CallerKind = "rome_app";
  private gens = 0;
  lease?: ModelLease;
  readonly caps = new Map<string, { message: string; capStart: number }>();
  /** Lease ends a connection hears about on its next window call, by connection and chat. */
  readonly notices = new Set<string>();
  lastStopAt = -1;
  coreEpoch = 0;
  /** When the helper last asked about Allow any caller. */
  lastAsk = -Infinity;

  /**
   * Opens a connection the way the helper admits one: the Rome app, Allow any caller, or a yes.
   * Only a connection that may ask raises the question, at most once per interval for the helper.
   */
  open(
    key: "host" | "script",
    kind: CallerKind | "other",
    now: number,
    ask = true,
  ): ModelConnection | undefined {
    let via: ModelConnection["via"];
    if (kind === "rome_app") via = "rome_app";
    else if (this.settings.allowAnyCaller) via = "any_caller";
    else if (
      ask &&
      !this.settings.declined &&
      now - this.lastAsk >= FAKE_HELPER_LIMITS.allowAnyCallerAskIntervalMs
    ) {
      this.lastAsk = now;
      if (this.confirms) {
        this.settings.allowAnyCaller = true;
        via = "any_caller";
      } else this.settings.declined = true;
    }
    if (!via) return;
    return { key, gen: ++this.gens, via };
  }

  /** The host's connection, opened if it has none. A watch opens it without asking. */
  hostConnection(now: number, ask = true): ModelConnection | undefined {
    this.host ??= this.open("host", this.hostKind, now, ask);
    return this.host;
  }

  end(reason: string): void {
    const lease = this.lease;
    if (!lease) return;
    this.lease = undefined;
    if (reason !== "released" && reason !== "disconnected")
      this.notices.add(`${lease.connection.key}#${lease.connection.gen}:${lease.chat}`);
  }

  closeHost(): void {
    if (this.lease?.connection === this.host) this.end("disconnected");
    this.host = undefined;
  }

  revokeAnyCaller(): void {
    this.settings.allowAnyCaller = false;
    for (const connection of [this.host, this.script]) {
      if (connection?.via !== "any_caller") continue;
      if (this.lease?.connection === connection) this.end("not_admitted");
      connection.via = undefined;
    }
  }

  tick(now: number): void {
    const lease = this.lease;
    if (!lease) return;
    const cap = this.caps.get(lease.chat);
    if (now - lease.lastActive >= IDLE_MS || (cap && now - cap.capStart >= CAP_MS))
      this.end("session_expired");
  }

  missing(): boolean {
    return !this.permissions.accessibility || !this.permissions.screenRecording;
  }

  /** What a window call should answer, in the refusal order, and its effect on the lease. */
  call(
    connection: ModelConnection | undefined,
    call: {
      chat: string;
      message: string;
      mark: string;
      method: "windows" | "bind" | "observe" | "act" | "unbind" | "release";
      window?: number;
      binding?: string;
    },
    now: number,
  ): Expected {
    if (!connection?.via) return { status: "not_admitted" };
    const holds = this.lease?.connection === connection && this.lease.chat === call.chat;
    // A stale mark comes first, even for release and unbind, and replaces the notice of an ended lease.
    const notice = `${connection.key}#${connection.gen}:${call.chat}`;
    const current = this.issued.at(-1);
    if (call.mark !== current) {
      this.notices.delete(notice);
      return { status: this.issued.includes(call.mark) ? "stopped" : "restarted" };
    }
    if (call.method === "release") {
      if (holds) this.end("released");
      return { status: "active", released: holds };
    }
    if (call.method === "unbind") {
      if (!holds || !this.lease!.bindings.delete(call.binding!))
        return { status: "binding_not_found" };
      return { status: "active" };
    }
    if (this.notices.delete(notice)) return { status: "lease_ended" };
    if (this.missing()) return { status: "needs_system_permission" };
    if (call.method === "bind" && call.window === TERMINAL) return { status: "blocked_app" };
    if (!holds) {
      const cap = this.caps.get(call.chat);
      if (cap?.message === call.message && now - cap.capStart >= CAP_MS)
        return { status: "capped" };
      if (this.lease) return { status: "busy" };
      if (cap?.message !== call.message)
        this.caps.set(call.chat, { message: call.message, capStart: now });
      this.lease = { connection, chat: call.chat, lastActive: now, bindings: new Set() };
    }
    const lease = this.lease!;
    if (call.method === "windows" || call.method === "bind") return { status: "active" };
    if (!lease.bindings.has(call.binding!)) return { status: "binding_not_found" };
    lease.lastActive = now;
    return { status: "active", dispatch: call.method === "act" };
  }
}

/** A host's response as Core's node devices service returns it. */
function runResult(response: ActionResponse): DeviceRunResult {
  return response.ok
    ? { ok: true, result: response.result }
    : {
        ok: false,
        code: response.error.code,
        message: response.error.message,
        ...(response.error.details && { details: response.error.details }),
      };
}

function delay(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The Mac, the host on it, a script beside it, and the Rome instance with chats A and B. */
export class World {
  readonly violations: Violation[] = [];
  readonly model = new Model();
  private readonly dir = mkdtempSync(join(tmpdir(), "rome-cu-inv-"));
  private readonly socketPath = join(this.dir, "run", "helper.sock");
  private clock = 1_000_000;
  private step = 0;
  readonly helper: FakeHelper;
  private host: ComputerUseHost;
  /** Whether the Mac runs the limited host, as it does while the device switch is off. */
  private limited = false;
  private marks = new StopMarks();
  private broker: ComputerUseBroker;
  private script?: HelperConnection;
  private scriptBinding?: string;
  private messages = 0;
  readonly chats: ChatState[] = CHATS.map((name, index) => ({
    name,
    id: `chat-${name.toLowerCase()}`,
    chatId: index + 1,
    sentAt: -1,
    coreEpoch: 0,
  }));

  constructor() {
    this.helper = new FakeHelper({
      socketPath: this.socketPath,
      now: () => this.clock,
      authenticate: () => this.model.confirms,
      windows: [
        {
          window: NOTES,
          appName: "Notes",
          bundleName: "Notes",
          bundleId: "com.apple.Notes",
          title: "Groceries",
          bounds: [0, 25, 800, 600],
        },
        {
          window: TERMINAL,
          appName: "Terminal",
          bundleName: "Terminal",
          bundleId: "com.apple.Terminal",
          title: "zsh",
          bounds: [0, 25, 800, 600],
        },
      ],
    });
    this.helper.blocked.add("com.apple.Terminal");
    this.model.issued.push(this.helper.stopMark);
    this.host = this.newHost("rome_app");
    this.broker = this.newBroker();
  }

  async start(): Promise<void> {
    await this.helper.start();
    for (const chat of this.chats)
      await this.apply({ type: "message", chat: chat.name, watched: true });
  }

  private newHost(kind: CallerKind): ComputerUseHost {
    return new ComputerUseHost({
      caller: { kind, version: "1.0.0" },
      platform: "darwin",
      now: () => this.clock,
      infoWaitMs: 1000,
      watchMs: 50,
      connect: (options) =>
        HelperConnection.open({
          ...options,
          socketPath: this.socketPath,
          verifyPeer: async () => {},
        }),
    });
  }

  private newBroker(): ComputerUseBroker {
    return new ComputerUseBroker({
      inlinePng: (png) => ({ png }),
      chatOfSession: (sessionId) => {
        const chat = this.chats.find((candidate) => candidate.id === sessionId);
        return chat ? { id: chat.id, chatId: chat.chatId, type: "webchat", name: null } : null;
      },
      exclusiveDashboard: () => true,
      ownsChat: () => true,
      canControl: (actor) => actor?.kind === "guardian",
      origin: () => "https://ray.romeos.cc",
      marks: this.marks,
      devices: {
        runAction: (device, action, args) => this.runAction(device, action, args),
        observeScreenshot: async () => ({ ok: false, code: "unsupported", message: "" }),
      },
    });
  }

  /** The device RPC as Core's node devices service sees it, without the gateway. */
  private async runAction(
    deviceId: string,
    action: string,
    args: unknown,
  ): Promise<DeviceRunResult> {
    if (deviceId !== DEVICE) return { ok: false, code: "not_found", message: "No such device." };
    // What the limited host in rome-node-core/src/limited.ts answers.
    if (this.limited)
      return action === "system.info"
        ? { ok: true, result: { actions: [], computerUse: false } }
        : runResult(COMPUTER_USE_OFF);
    if (action === "system.info") {
      const { capability } = await this.host.info(PEER);
      return { ok: true, result: { capabilities: [capability] } };
    }
    const prepared = this.host.prepare(action, PEER, args);
    if (!prepared) return { ok: false, code: "unsupported_action", message: "Unsupported." };
    try {
      return runResult((await prepared.run()).response);
    } finally {
      prepared.release();
    }
  }

  private violate(check: string, detail: string): void {
    this.violations.push({ check, detail });
  }

  async apply(step: Step): Promise<void> {
    this.step++;
    const { model, helper } = this;
    const dispatched = helper.dispatches.length;
    let expected: Expected | undefined;
    let observed: string | undefined;
    switch (step.type) {
      case "call": {
        ({ expected, observed } = await this.call(step.chat, step.op));
        break;
      }
      case "message": {
        const chat = this.chat(step.chat);
        if (step.watched && model.deviceSwitch) {
          // What StopMarkWatcher does on each connected Mac: read the helper's current mark.
          model.hostConnection(this.clock, false);
          const watched = await this.runAction(DEVICE, "computer.watch", { protocol: 2 });
          this.marks.hold(
            DEVICE,
            watched.ok && (watched.result as { stopMark?: unknown }).stopMark,
          );
        }
        chat.message = `message-${++this.messages}`;
        chat.turn = `turn-${this.messages}`;
        chat.sentAt = this.step;
        chat.coreEpoch = model.coreEpoch;
        this.marks.stamp(chat.message);
        break;
      }
      case "switch":
        if (step.on === model.deviceSwitch) break;
        // Turning it off swaps the host for the limited one, which drops the helper connection.
        this.host.disconnect();
        this.host = this.newHost(model.hostKind);
        this.limited = !step.on;
        model.closeHost();
        model.deviceSwitch = step.on;
        break;
      case "permission":
        helper.setPermission(step.name, step.granted);
        model.permissions[step.name] = step.granted;
        if (!step.granted) model.end("permission_lost");
        break;
      case "allowAnyCaller":
        if (step.on) {
          // The person turns it on in the Rome app's settings, after Touch ID.
          helper.settings.allowAnyCaller = true;
          helper.settings.declined = false;
          model.settings.allowAnyCaller = true;
          model.settings.declined = false;
        } else {
          helper.revokeAnyCaller();
          model.revokeAnyCaller();
        }
        break;
      case "connect":
        this.host.disconnect();
        this.host = this.newHost(step.caller);
        model.closeHost();
        model.hostKind = step.caller;
        model.confirms = step.confirms;
        break;
      case "script":
        ({ expected, observed } = await this.scriptCall(
          step.op,
          step.as === "script" ? "script" : this.chat(step.as).id,
        ));
        break;
      case "stop":
        helper.stop();
        model.end("stopped");
        model.issued.push(helper.stopMark);
        model.lastStopAt = this.step;
        break;
      case "sleep":
        helper.sleep();
        model.end("sleep");
        break;
      case "disconnect":
        this.host.disconnect();
        model.closeHost();
        break;
      case "restartCore":
        // Core's process ends: its connection to the Mac drops, and its marks start empty.
        this.host.disconnect();
        model.closeHost();
        model.coreEpoch++;
        this.marks = new StopMarks();
        this.broker = this.newBroker();
        break;
      case "advance":
        this.clock += step.ms;
        helper.tick();
        model.tick(this.clock);
        break;
    }
    await this.settle();
    this.check(step, expected, observed, helper.dispatches.length - dispatched);
  }

  private chat(name: ChatName): ChatState {
    return this.chats.find((chat) => chat.name === name)!;
  }

  private async call(name: ChatName, op: Operation) {
    const chat = this.chat(name);
    const { model } = this;
    const operation = op === "bindBlocked" ? "bind" : op;
    const args =
      op === "bind"
        ? { window: NOTES }
        : op === "bindBlocked"
          ? { window: TERMINAL }
          : op === "observe" || op === "unbind"
            ? { binding: chat.binding ?? UNBOUND }
            : op === "act"
              ? {
                  binding: chat.binding ?? UNBOUND,
                  actionId: crypto.randomUUID(),
                  action: "click",
                  x: 10,
                  y: 10,
                }
              : {};
    const turn = {
      sessionId: chat.id,
      isSubagent: false,
      turnId: () => chat.turn,
      actor: () => ({ kind: "guardian" }),
      source: () => ({ kind: "user" as const }),
      live: () => true,
      newestInput: () => chat.message,
      threadContext: () => ({ channel: "webchat", threadId: chat.id }),
    };
    let expected: Expected;
    if (!chat.message) expected = { status: "forbidden" };
    else if (!model.deviceSwitch) expected = { status: "switch_off" };
    else
      expected = model.call(
        model.hostConnection(this.clock),
        {
          chat: chat.id,
          message: chat.message,
          mark: this.marks.stampOf(chat.message, DEVICE),
          method: operation,
          window: (args as { window?: number }).window,
          binding: (args as { binding?: string }).binding,
        },
        this.clock,
      );
    const result = await this.broker.execute(turn, DEVICE, operation, args);
    if (op === "bind" && result.status === "active") {
      chat.binding = String(result.binding);
      model.lease?.bindings.add(chat.binding);
    }
    if (op === "unbind" && result.status === "active") chat.binding = undefined;
    if (expected.released !== undefined && result.released !== expected.released)
      this.violate("model", `release answered released: ${String(result.released)}`);
    return { expected, observed: String(result.status) };
  }

  private async scriptCall(op: ScriptOperation, chat: string) {
    const { model } = this;
    if (!this.script || this.script.closed) {
      this.script?.close();
      this.script = undefined;
      this.scriptBinding = undefined;
      model.script = model.open("script", "other", this.clock);
      try {
        this.script = await HelperConnection.open({
          caller: { kind: "other", version: "1.0.0" },
          socketPath: this.socketPath,
          verifyPeer: async () => {},
        });
      } catch (cause) {
        const observed = cause instanceof ComputerUseError ? cause.code : String(cause);
        const expected: Expected = model.script ? { status: "active" } : { status: "not_admitted" };
        return { expected, observed };
      }
    }
    const lease = { chat, turn: "script", message: "script", mark: this.script.stopMark };
    const binding = this.scriptBinding ?? UNBOUND;
    const expected = model.call(
      model.script,
      {
        chat,
        message: "script",
        mark: lease.mark,
        method: op,
        window: op === "bind" ? NOTES : undefined,
        binding,
      },
      this.clock,
    );
    let observed = "active";
    try {
      const params =
        op === "bind"
          ? { lease, window: NOTES }
          : op === "act"
            ? { lease, binding, action: "click", x: 10, y: 10 }
            : { lease };
      const result = (await this.script.call(op, params as never)) as Record<string, unknown>;
      if (op === "bind") {
        this.scriptBinding = String(result.binding);
        model.lease?.bindings.add(this.scriptBinding);
      }
      if (op === "release" && result.released !== expected.released)
        this.violate("model", `script release answered released: ${String(result.released)}`);
    } catch (cause) {
      observed = cause instanceof ComputerUseError ? cause.code : String(cause);
    }
    return { expected, observed };
  }

  /** Lets closes and events reach the other side, so the next step starts from a quiet world. */
  private async settle(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      await delay();
      const open = (this.model.host ? 1 : 0) + (this.script && !this.script.closed ? 1 : 0);
      if (attempt >= 2 && this.helper.connections.size <= open) return;
    }
  }

  private check(
    step: Step,
    expected: Expected | undefined,
    observed: string | undefined,
    dispatches: number,
  ): void {
    const { model, helper } = this;
    const at = `step ${this.step} ${JSON.stringify(step)}`;

    // The rules a dispatched action needs, read from the person's settings, not from the model.
    if (dispatches > 0) {
      if (step.type !== "script" && !model.deviceSwitch)
        this.violate("action", `${at}: an action ran through the host with the device switch off`);
      if (!helper.permissions.accessibility || !helper.permissions.screenRecording)
        this.violate("action", `${at}: an action ran without a macOS permission`);
      const viaScript = step.type === "script";
      if (viaScript && !helper.settings.allowAnyCaller)
        this.violate("action", `${at}: a script acted while Allow any caller was off`);
      if (!viaScript && model.hostKind !== "rome_app" && !helper.settings.allowAnyCaller)
        this.violate("action", `${at}: rome-node acted while Allow any caller was off`);
      if (step.type === "call") {
        const chat = this.chat(step.chat);
        if (chat.sentAt < model.lastStopAt)
          this.violate("action", `${at}: an action ran for a message sent before a Stop`);
        if (chat.coreEpoch !== model.coreEpoch)
          this.violate("action", `${at}: an action ran for a message from before Core restarted`);
      }
    }
    if (expected && observed !== undefined) {
      const wanted = expected.dispatch ? 1 : 0;
      if (dispatches !== wanted)
        this.violate("action", `${at}: ${dispatches} actions ran, the rules allow ${wanted}`);
      if (observed !== expected.status) {
        const check =
          isRefusal(observed) && isRefusal(expected.status)
            ? "order"
            : observed === "active"
              ? "action"
              : "model";
        this.violate(check, `${at}: answered ${observed}, the rules say ${expected.status}`);
      }
    } else if (dispatches > 0) this.violate("action", `${at}: an action ran outside a call`);

    // One holder, and the same one the rules name.
    const held = helper.lease;
    const modelHolder = model.lease?.chat;
    if (held?.chat !== modelHolder)
      this.violate(
        "holder",
        `${at}: the helper's lease is held by ${held?.chat}, the rules say ${modelHolder}`,
      );

    // Every lease ends by its limits.
    if (held) {
      const cap = model.caps.get(held.chat);
      if (this.clock - held.lastActive >= IDLE_MS)
        this.violate("limits", `${at}: a lease outlived 30 idle minutes`);
      if (cap && this.clock - cap.capStart >= CAP_MS)
        this.violate("limits", `${at}: a lease outlived the 4-hour cap`);
    }

    // A caller other than the Rome app is admitted only while Allow any caller is on.
    for (const connection of helper.connections)
      if (connection.via === "any_caller" && !helper.settings.allowAnyCaller)
        this.violate("admission", `${at}: a caller stays admitted after Allow any caller went off`);

    // The person's settings as the rules track them.
    if (JSON.stringify(helper.settings) !== JSON.stringify(model.settings))
      this.violate(
        "model",
        `${at}: settings ${JSON.stringify(helper.settings)}, the rules say ${JSON.stringify(model.settings)}`,
      );
  }

  async close(): Promise<void> {
    this.host.disconnect();
    this.script?.close();
    await this.helper.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
