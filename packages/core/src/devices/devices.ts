// The interface of Rome's devices module, fixed 2026-12-23. Changed since,
// the same day: `formerIds` added; for step 2, `lastReportAt` became
// `lastSeenAt`, and bytes became files. `offBecause`
// and `personal` added.
//
// A device is a phone or a computer the person signed in to their Rome Cloud
// account. Devices are a source of tools beside connections and apps. The
// interface layer joins the sources, checks who is asking, and offers
// `device:<tool>` as an action with the device beside its arguments.
//
// Everything Rome does with a device goes through `Devices`. How the module
// reaches Rome Cloud and Rome Node, and where it keeps reports, stays inside it.
// Starting Rome Node itself is about no device, so it is not here.

import type { Effect } from "effect";

export interface Devices {
  /** Every device in the person's Rome Cloud account. A lost phone never says
   *  goodbye, so Rome Cloud decides which there are. While it is out of reach,
   *  this is the last list it gave. */
  list(): Effect.Effect<readonly Device[]>;

  /** Every tool of every ability that is on, once each, however many devices
   *  have it. */
  tools(): Effect.Effect<readonly DeviceTool[]>;

  /** Runs a tool on the device named, once and now. Nothing is kept for later,
   *  no other device is used in its place, and it is never sent twice. */
  callTool(call: DeviceCall): Effect.Effect<ToolResult, NotRun | NoAnswer>;

  rename(device: string, name: string): Effect.Effect<void, NotRun | NoAnswer>;

  /** Rome can no longer reach the device, until someone signs in on it again. It
   *  is then a new device, and nothing saved for this one follows it. */
  remove(device: string): Effect.Effect<void, NotRun | NoAnswer>;

  /** A device says what it lets Rome do: all of it, whenever it changes. The
   *  module asks a device that does not say so by itself, such as a computer. It
   *  replaces what the device said before, under a former id too. */
  receiveReport(report: DeviceReport): Effect.Effect<void>;
}

export interface Device {
  /** What calls and saved routines name. It is never given to another device. */
  readonly id: string;
  /** `My iPhone`, for people. Two devices may have the same. */
  readonly name: string;
  readonly platform?: string;
  /** As last checked. Absent while not known: only a call finds out for sure. */
  readonly online?: boolean;
  /** When it last reached Rome or Rome Cloud. */
  readonly lastSeenAt?: string;
  /** Why it runs nothing now, though it is online. */
  readonly problem?: string;
  /** Its Rome is too old for something Rome can do with such a device, so the
   *  person should update it there. As last learned from the device. */
  readonly needsUpdate?: boolean;
  /** The phone itself, the same after a new sign-in. Synced data is kept by it. */
  readonly installId?: string;
  /** The ids this same phone had before it signed in again, known by its
   *  `installId`. Whoever saved one of them moves on to `id`. A call does not
   *  take one. */
  readonly formerIds?: readonly string[];
  /** Empty until the device reports. */
  readonly abilities: readonly Ability[];
}

/** What the person turns on or off, on the device: `Calendar`. */
export interface Ability extends AbilityText {
  readonly id: string;
  /** Rome can use it: it is switched on, and the device's system allows it. */
  readonly on: boolean;
  /** Only when off, and when the device says why. `not_allowed`: the device's
   *  system refuses it, so its switch in the Rome app does not help. It is said
   *  first when the switch is off too. */
  readonly offBecause?: "switched_off" | "not_allowed";
  /** Its tools read the person's own data, such as their health or calendar.
   *  Absent when the device does not say. */
  readonly personal?: boolean;
  /** The same text by language, such as `zh-CN`. */
  readonly labels?: Readonly<Record<string, AbilityText>>;
  readonly icon?: string;
  /** The synced data that comes from the same place, such as `apple_health`. */
  readonly syncs?: string;
}

export interface AbilityText {
  readonly title: string;
  readonly summary?: string;
}

export interface DeviceTool extends Omit<ReportedTool, "inputSchema"> {
  /** The ability's id. */
  readonly ability: string;
  /** The devices that have it on now, each with the schema it reported. */
  readonly devices: readonly { device: string; inputSchema: object }[];
}

export interface DeviceCall {
  /** Always named. The module never picks a device. */
  readonly device: string;
  readonly tool: string;
  /** Goes to the device as it is. A property whose schema has `format: "file"`
   *  is a file on Rome's disk, given by its path, and the device gets its bytes. */
  readonly args: Record<string, unknown>;
}

/** Nothing happened. */
export interface NotRun {
  readonly _tag: "NotRun";
  readonly reason:
    | "no_such_device"
    | "off"
    | "offline"
    | "unknown_tool"
    | "bad_arguments"
    /** Rome itself cannot reach devices now. */
    | "unavailable";
  /** Why, and what to do next. */
  readonly message: string;
}

/** It was sent and no answer came, so whether it happened is unknown. */
export interface NoAnswer {
  readonly _tag: "NoAnswer";
  readonly message: string;
}

/** MCP's `CallToolResult`. Bytes, such as a screenshot or a file of any size, are
 *  a file on Rome's disk, named by a `resource_link` block with a `file:` URI. It
 *  is the caller's to move or delete. */
export interface ToolResult {
  readonly content: readonly { type: string; [key: string]: unknown }[];
  readonly structuredContent?: Record<string, unknown>;
  /** The device ran the tool and it failed. */
  readonly isError?: boolean;
}

/** The module's own form. The web API turns what older apps send into it. */
export interface DeviceReport {
  readonly device: string;
  readonly installId?: string;
  readonly abilities: readonly (Ability & { readonly tools: readonly ReportedTool[] })[];
}

export interface ReportedTool {
  /** `calendar.create`. One device has it once. */
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly inputSchema: object;
}
