import type { SessionActor } from "../access/session-actor.js";
import type { RomeTool, RomeToolResult, TurnTier, WidgetDrawing } from "../agent/index.js";
import type { NotifyLevel } from "../instance/notify-client.js";
import type { DeviceKind } from "../device-abilities/connect-card.js";
import type { ThreadContext } from "./types.js";

/** What a session-tools provider sees of the session it equips. */
export interface SessionToolContext {
  /** Canonical agent id, e.g. `core:main`. */
  agentName: string;
  channelThreadKey: string;
  /** Runtime session id. */
  sessionId: string;
  isSubagent: boolean;
  /** How the session's place draws widgets: as cards, or as plain text. */
  widgets: WidgetDrawing;
  /** The running turn's id, or undefined between turns. */
  getTurnId(): string | undefined;
  getTurnSharedContext?(): Record<string, unknown> | undefined;
  /** The running turn's thread, else the session's. */
  getThreadContext(): ThreadContext | undefined;
  /** The level the running turn pushes its first said message at, or
   *  undefined when it pushes nothing. */
  getTurnPushLevel(): NotifyLevel | undefined;
  /** The id of the one Concierge task the running turn reports on, or
   *  undefined when it reports on none or on several. */
  getTurnReportedTask(): string | undefined;
  /** Who the running turn acts for, or undefined for a turn no person started. */
  getTurnActor?(): SessionActor | undefined;
  /** What the running turn's tools may reach (docs/design/access.md). */
  getTurnTier?(): TurnTier;
  /**
   * The connect card for the device kind `kind` names, as `connect_service`
   * answers it, or null when it names no device kind: for a session whose own
   * `connect_service` connects the rest.
   */
  connectDevice?(kind: string): Promise<RomeToolResult | null>;
  /** The device kinds `connectDevice` connects, for the tool to describe. */
  connectDeviceKinds?: readonly DeviceKind[];
  /** Capture at tool-handler entry, before async setup. The sender refuses a changed source. */
  captureTaskInput?(): TaskInputSender;
}

/** One task send stays bound to the turn that started its tool callback. */
export type TaskInputSender = (<T>(
  chatId: string,
  body: { text: string; skillName?: string },
  send: () => Promise<T>,
) => Promise<T>) & {
  /**
   * Whether the turn it was captured in is still the source a send would
   * deliver for, for work that sends nothing, such as installing a schedule.
   */
  isCurrent?: () => boolean;
};

/**
 * Supplies the extra tools one session carries. Asked each time the session
 * opens its provider, so an answer that depends on settings follows them on
 * the next open. An empty answer registers nothing.
 */
export type SessionToolsProvider = (context: SessionToolContext) => Promise<RomeTool[]>;
