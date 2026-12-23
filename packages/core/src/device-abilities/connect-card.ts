// The connect card for an ability of one of the guardian's devices. Pressing
// Connect opens the device's own flow. Concept:
// docs/rome-node.md#devices-in-rome.

import { WIDGET_UI_ICONS, type WidgetUi, type WidgetUiIcon } from "@rome-os/app-runtime";
import { promptCardUi } from "@rome/api-types/prompt-card";
import { cardShown, type ConnectCardAnswer } from "../connections/connect-card.js";
import { isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import type { Ability, AbilityText, Device } from "../devices/devices.js";
import { devicesWith } from "./find.js";

/** A device kind the card connects: an ability that a device reported. */
export interface DeviceKind extends Omit<AbilityText, "title"> {
  /** The ability's id. */
  kind: string;
  /** Its title. */
  label: string;
  /** Its title and summary by language, as the device has them. */
  labels?: Ability["labels"];
  /** The icon the device names for it, such as `calendar`. */
  icon?: string;
}

/** The path of the page that connects a device kind; the phone's app opens its own flow there. */
export function deviceConnectPath(kind: string): string {
  return `/connections/device/${encodeURIComponent(kind)}`;
}

/**
 * The card for a device kind, in the words of the ability's own page: its
 * icon, name and what it lets Rome do, as the device declared them, and Rome's
 * own strings for the buttons, which each reader shows in the guardian's
 * language. Built as the share-location card is, so the two read as one
 * family. A device that declared no summary gets a generic line, and one
 * whose icon no reader draws gets none. The device's app runs the flow and
 * sends `check` itself when it ends, so the card offers no button for it, and
 * core takes that event without one (`CORE_UNSHOWN_EVENTS` in widget-events).
 */
export function deviceConnectCardUi(kind: string, words: AbilityText, icon?: string): WidgetUi {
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
export function deviceWords(device: DeviceKind, language?: string | null): AbilityText {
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
 * The device kinds the card connects: each ability a device reported, on or
 * off, once. An ability named as a kind Rome connects itself is left out, so a
 * kind always means one thing. The words are the first ones reported in
 * device-id order, so they stay the same when a device turns an ability on or off.
 */
export function deviceKinds(devices: readonly Device[]): DeviceKind[] {
  const kinds = new Map<string, DeviceKind>();
  for (const { abilities } of [...devices].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    for (const { id, title, summary, icon, labels } of abilities) {
      if (isOAuthProvider(id)) continue;
      const known = kinds.get(id);
      kinds.set(id, {
        kind: id,
        label: known?.label ?? title,
        summary: known?.summary ?? summary,
        icon: known?.icon ?? icon,
        labels: known?.labels ?? (labels && Object.keys(labels).length > 0 ? labels : undefined),
      });
    }
  }
  return [...kinds.values()];
}

/** The names of the devices that have the ability on: of the device the
 *  guardian asks from alone, or of any without one. */
export function devicesWithOn(
  devices: readonly Device[],
  kind: string,
  askingDeviceId?: string,
): string[] {
  return devicesWith(devices, (ability) => ability.id === kind && ability.on)
    .filter(({ device }) => !askingDeviceId || device.id === askingDeviceId)
    .map(({ device }) => device.name);
}

/** The card's line for an ability that the device's system refuses. Its Connect
 *  then answers at once, or has nothing to turn on. */
function notAllowedNote(title: string, devices: string, language?: string | null): string {
  if (language === "zh-CN")
    return `${devices} 的系统没有允许 Rome 使用「${title}」。请先在该设备的系统设置里允许，再点「连接」。`;
  if (language === "zh-TW")
    return `${devices} 的系統沒有允許 Rome 使用「${title}」。請先在該裝置的系統設定裡允許，再點「連線」。`;
  return `The system on ${devices} doesn't let Rome use ${title}. Allow it in that device's settings, then press Connect.`;
}

/** The connect card for a device kind. Its Connect opens the device's page,
 *  which the device's own app turns into its flow. */
export function deviceCardRequest(
  device: DeviceKind,
  /** The device the guardian asks from: the card's checks read it alone. */
  askingDeviceId?: string,
  /** The guardian's language (`en`, `zh-CN`, `zh-TW`): the card's words follow it where the device has them. */
  language?: string | null,
  /** The names of the devices it is for, when the system of each refuses the ability. */
  notAllowedOn?: readonly string[],
): ConnectCardAnswer {
  const words = deviceWords(device, language);
  const summary = notAllowedOn
    ? notAllowedNote(words.title, notAllowedOn.join(", "), language)
    : words.summary;
  return {
    status: "card",
    props: {
      kind: device.kind,
      label: device.label,
      title: words.title,
      ...(summary ? { summary } : {}),
      ...(device.icon ? { icon: device.icon } : {}),
      device: true,
      ...(askingDeviceId ? { deviceId: askingDeviceId } : {}),
    },
    noCard:
      "This conversation cannot show the connect card. Ask the guardian, in a message, " +
      (notAllowedOn
        ? `to allow ${device.label} for Rome in the settings of ${notAllowedOn.join(", ")}, whose system refuses it`
        : `to turn on ${device.label} in the Rome app on their device`) +
      ", then wait for their reply.",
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
