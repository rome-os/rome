// The connect card for an ability of one of the guardian's devices. Pressing
// Connect opens the device's own flow. Concept: docs/design/connections.md.

import { WIDGET_UI_ICONS, type WidgetUi, type WidgetUiIcon } from "@rome-os/app-runtime";
import { promptCardUi } from "@rome/api-types/prompt-card";
import { cardShown, type ConnectCardAnswer } from "../connections/connect-card.js";
import type { LivePointer, LiveTurn } from "../connections/device/live-route.js";
import { isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import type { DeviceLabel } from "../devices/report.js";
import type { DeviceConnection } from "../devices/repository.js";

/** A device connection kind the card connects: a capability a device reported. */
export interface DeviceKind {
  kind: string;
  label: string;
  /** What it lets Rome do, in English, as the device's page says. */
  summary?: string;
  /** Its name and summary by language, as the device has them. */
  labels?: Record<string, DeviceLabel>;
  /** The icon the device names for it, such as `calendar`. */
  icon?: string;
  /** How it stands now, the best of the devices that report it. */
  state?: DeviceConnection["state"];
  /** The device that reports it, by name, when one does. */
  device?: string;
}

/**
 * How a device kind stands for one turn: the connection the live route
 * chooses, on the asking device alone when there is one.
 */
export interface DeviceKindState {
  state: DeviceConnection["state"] | "not_connected";
  /** The device's name, when the connection has one. */
  device?: string;
  /** The device the guardian asks from, which the card then checks alone. */
  askingDeviceId?: string;
}

/** A live route's pointer as `connect_service` reads it. */
export function deviceKindState(pointer: LivePointer, turn: LiveTurn): DeviceKindState {
  return {
    state: pointer.state,
    ...(pointer.state !== "not_connected" && pointer.device.name
      ? { device: pointer.device.name }
      : {}),
    ...(turn.askingDeviceId ? { askingDeviceId: turn.askingDeviceId } : {}),
  };
}

/** The path of the page that connects a device kind; the phone's app opens its own flow there. */
export function deviceConnectPath(kind: string): string {
  return `/connections/device/${encodeURIComponent(kind)}`;
}

/**
 * The card for a device kind, in the words of the capability's own page: its
 * icon, name and what it lets Rome do, as the device declared them, and Rome's
 * own strings for the buttons, which each reader shows in the guardian's
 * language. Built as the share-location card is, so the two read as one
 * family. A device that declared no summary gets a generic line, and one
 * whose icon no reader draws gets none. The device's app runs the flow and
 * sends `check` itself when it ends, so the card offers no button for it, and
 * core takes that event without one (`CORE_UNSHOWN_EVENTS` in widget-events).
 */
export function deviceConnectCardUi(kind: string, words: DeviceLabel, icon?: string): WidgetUi {
  const context = { kind, device: true };
  return promptCardUi({
    ...(icon && isWidgetIcon(icon) ? { icon } : {}),
    title: words.title,
    note: words.summary ?? {
      rome: "deviceConnectNote",
      english: "So your Rome can read the data you allow.",
    },
    dismiss: { label: { rome: "notNow", english: "Not now" }, event: "dismiss", context },
    confirm: { label: { rome: "connect", english: "Connect" }, event: "connect", context },
  });
}

function isWidgetIcon(name: string): name is WidgetUiIcon {
  return (WIDGET_UI_ICONS as readonly string[]).includes(name);
}

/**
 * A device kind's name and summary in the guardian's language, else in English.
 * Traditional Chinese reads the Simplified words before English, since devices
 * may not have Traditional ones.
 */
export function deviceWords(device: DeviceKind, language?: string | null): DeviceLabel {
  const local =
    (language && device.labels?.[language]) ||
    (language === "zh-TW" ? device.labels?.["zh-CN"] : undefined);
  if (local) return local;
  const english = device.labels?.en;
  return {
    title: english?.title ?? device.label,
    ...((english?.summary ?? device.summary)
      ? { summary: english?.summary ?? device.summary }
      : {}),
  };
}

/**
 * The device kinds the card connects: each capability a device reported,
 * once, under its title. A capability named as a kind Rome connects itself
 * is left out, so a kind always means one thing.
 */
export function deviceKinds(connections: readonly DeviceConnection[]): DeviceKind[] {
  const rank = { working: 0, off: 1, broken: 2 } as const;
  const kinds = new Map<string, DeviceKind>();
  // A kind's summary is the first one reported in device-id order, whatever
  // each connection's state, so `connect_service`'s description does not
  // change when the devices' states do.
  const summaries = new Map<string, string>();
  for (const connection of connections) {
    if (connection.summary && !summaries.has(connection.capability)) {
      summaries.set(connection.capability, connection.summary);
    }
  }
  for (const connection of connections) {
    if (isOAuthProvider(connection.capability)) continue;
    const known = kinds.get(connection.capability);
    if (known?.state && rank[known.state] <= rank[connection.state]) continue;
    const summary = summaries.get(connection.capability);
    kinds.set(connection.capability, {
      kind: connection.capability,
      label: known?.label ?? connection.title,
      ...(summary ? { summary } : {}),
      ...(connection.icon ? { icon: connection.icon } : {}),
      ...(connection.labels && Object.keys(connection.labels).length > 0
        ? { labels: connection.labels }
        : {}),
      state: connection.state,
      ...(connection.device.name ? { device: connection.device.name } : {}),
    });
  }
  return [...kinds.values()];
}

/** The connect card for a device kind. Its Connect opens the device's page,
 *  which the device's own app turns into its flow. */
export function deviceCardRequest(
  device: DeviceKind,
  /** The device the guardian asks from: the card's checks read its connection alone. */
  askingDeviceId?: string,
  /** The guardian's language (`en`, `zh-CN`, `zh-TW`): the card's words follow it where the device has them. */
  language?: string | null,
): ConnectCardAnswer {
  const words = deviceWords(device, language);
  return {
    status: "card",
    props: {
      kind: device.kind,
      label: device.label,
      title: words.title,
      ...(words.summary ? { summary: words.summary } : {}),
      ...(device.icon ? { icon: device.icon } : {}),
      device: true,
      ...(askingDeviceId ? { deviceId: askingDeviceId } : {}),
    },
    noCard:
      "This conversation cannot show the connect card. Ask the guardian, in a message, " +
      `to turn on ${device.label} in the Rome app on their device, then wait for their reply.`,
    shown: cardShown(device.label),
  };
}

/** The card described as data, for the device kind a stored card's props name,
 *  or null when they name none. */
export function deviceCardUiFromProps(props: unknown): WidgetUi | null {
  const { kind, label, title, summary, icon, device } = (props ?? {}) as Record<string, unknown>;
  if (device !== true || typeof kind !== "string" || typeof label !== "string") return null;
  // A card stored before the words came from the device names only its label.
  return deviceConnectCardUi(
    kind,
    {
      title: typeof title === "string" && title ? title : label,
      ...(typeof summary === "string" && summary ? { summary } : {}),
    },
    typeof icon === "string" ? icon : undefined,
  );
}
