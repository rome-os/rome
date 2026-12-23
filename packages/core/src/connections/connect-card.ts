import { WIDGET_UI_ICONS, type WidgetUi, type WidgetUiIcon } from "@rome-os/app-runtime";
import { promptCardUi } from "@rome/api-types/prompt-card";
import {
  getEnabledOAuthProviders,
  githubConnectKind,
  isOAuthProvider,
  connectCardLabel,
  type OAuthProvider,
} from "./oauth/oauth-providers.js";
import { createRomeCloudOAuthStartUrl } from "./oauth/rome-cloud-oauth.js";
import type { LivePointer, LiveTurn } from "./device/live-route.js";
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
 * The card that connects a connection kind Rome connects itself, such as
 * GitHub, described as data. Core owns it: its events go to core's handlers in
 * `api/routes/widget-events.ts`, which open the kind's authorization page and
 * answer the agent once the connection is working.
 */
export function connectCardUi(
  kind: string,
  kindLabel: string,
  device = false,
  words?: DeviceLabel,
  icon?: string,
): WidgetUi {
  if (device) return deviceConnectCardUi(kind, words ?? { title: kindLabel }, icon);
  const context = { kind };
  return {
    components: [
      { id: "root", component: "Column", children: ["title", "note", "actions"] },
      { id: "title", component: "Text", text: `Connect ${kindLabel}`, variant: "h4" },
      {
        id: "note",
        component: "Text",
        text: `Press Connect and authorize ${kindLabel} in the page that opens, then come back and press I've authorized.`,
        variant: "caption",
      },
      {
        id: "actions",
        component: "Row",
        children: ["dismiss", "check", "connect"],
        justify: "end",
      },
      {
        id: "dismiss",
        component: "Button",
        child: "dismiss-label",
        variant: "borderless",
        action: { event: { name: "dismiss", context } },
      },
      { id: "dismiss-label", component: "Text", text: "Dismiss" },
      {
        id: "check",
        component: "Button",
        child: "check-label",
        action: { event: { name: "check", context } },
      },
      { id: "check-label", component: "Text", text: "I've authorized" },
      {
        id: "connect",
        component: "Button",
        child: "connect-label",
        variant: "primary",
        action: { event: { name: "connect", context } },
      },
      { id: "connect-label", component: "Text", text: "Connect" },
    ],
  };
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
function deviceConnectCardUi(kind: string, words: DeviceLabel, icon?: string): WidgetUi {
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

/** The connection kinds the card connects: those Rome connects itself. */
export function connectableKinds(): OAuthProvider[] {
  return getEnabledOAuthProviders();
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

/**
 * Names a kind Rome connects itself goes by beside its kind and its card's
 * name: the Connector's toolkit for it, which a `connection_required` from the
 * Connector may name.
 */
export const KIND_ALIASES: Readonly<Record<string, OAuthProvider>> = {
  gmail: "google",
  outlook: "microsoft",
};

/**
 * The connection kind `connect_service` was asked for, or why it can't connect
 * it. A kind may be named by its id, by the name its card shows ("Gmail"), or
 * by its connector toolkit ("outlook"), in any case. GitHub's two connections
 * are both named `github`, and the card picks the one to connect.
 */
export function parseConnectServiceInput(
  input: unknown,
  devices: readonly DeviceKind[] = [],
):
  | { ok: true; kind: OAuthProvider; device?: undefined }
  | { ok: true; kind: string; device: DeviceKind }
  | { ok: false; error: string } {
  const raw = (input as { kind?: unknown } | null)?.kind;
  const kinds = connectableKinds();
  if (typeof raw === "string" && kinds.includes(raw as OAuthProvider)) {
    return { ok: true, kind: raw as OAuthProvider };
  }
  const exact = devices.find((d) => d.kind === raw);
  if (exact) return { ok: true, kind: exact.kind, device: exact };
  const wanted = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const oauth =
    kinds.find((kind) => kind === wanted) ??
    (KIND_ALIASES[wanted] && kinds.includes(KIND_ALIASES[wanted])
      ? KIND_ALIASES[wanted]
      : undefined) ??
    kinds.find((kind) => connectCardLabel(kind).toLowerCase() === wanted);
  if (wanted && oauth) {
    // GitHub's two connections share a name: the card picks one.
    return { ok: true, kind: oauth === "github_app" && wanted !== "github_app" ? "github" : oauth };
  }
  const device =
    wanted &&
    devices.find((d) => d.kind.toLowerCase() === wanted || d.label.toLowerCase() === wanted);
  if (device) return { ok: true, kind: device.kind, device };
  const all = [...kinds, ...devices.map((d) => d.kind)];
  return { ok: false, error: `kind must be one of ${all.map((k) => `"${k}"`).join(", ")}.` };
}

/**
 * What asking the guardian to connect one kind comes to, wherever it is
 * asked from. `card` is the connect card's props, for the chat to draw;
 * `noCard` is what the agent says instead where no card draws; `shown` is what
 * it reads once the card is up. `answer` is said with no card: the kind
 * already works, or it cannot be connected here.
 */
export type ConnectCardRequest =
  | { status: "refused"; error: string }
  | { status: "answer"; message: string }
  | {
      status: "card";
      props: Record<string, unknown>;
      noCard: string;
      shown: string;
    };

/** A request that names a kind the card connects. */
export type ConnectCardAnswer = Exclude<ConnectCardRequest, { status: "refused" }>;

/** Where the connect card's kinds and a device kind's state come from. */
export interface ConnectCardSources {
  /** The device kinds devices reported. */
  devices?: readonly DeviceKind[];
  /** How a device kind stands for the turn that asks, on its asking device alone when it has one. */
  deviceState?: (kind: string) => DeviceKindState | undefined;
  /** The guardian's language, which a device card's words follow. */
  language?: () => Promise<string | null>;
  /** Whether a connection of `kind` gives Rome access, working or broken. */
  connected?: (kind: string) => boolean;
  /** How the connections of `kind` stand now: `working` when one works, else `broken` when one is, else null. */
  kindState?: (kind: string) => "working" | "broken" | null;
}

/** The connect card for the kind `input` names, or why there is none. */
export async function connectCardRequest(
  input: unknown,
  sources: ConnectCardSources,
): Promise<ConnectCardRequest> {
  const devices = sources.devices ?? [];
  const parsed = parseConnectServiceInput(input, devices);
  if (!parsed.ok) return { status: "refused", error: parsed.error };
  if (!parsed.device) {
    // GitHub connects through Rome's GitHub App, as Settings offers it first.
    const kind =
      parsed.kind === "github"
        ? githubConnectKind({
            oauthConnected: sources.connected?.("github") ?? false,
            appOffered: connectableKinds().includes("github_app"),
          })
        : parsed.kind;
    // A kind that already works needs no card; a broken one gets the card
    // that connects it again.
    if (sources.kindState?.(kind) === "working") {
      return {
        status: "answer",
        message: `${connectCardLabel(kind)} is already connected. Go ahead; no card shown.`,
      };
    }
    return oauthCardRequest(kind);
  }
  // A device kind that already works needs no card: read as it stands now.
  const now = sources.deviceState?.(parsed.kind);
  if (now?.state === "working") {
    return {
      status: "answer",
      message: `${parsed.device.label} is already connected${now.device ? ` on ${now.device}` : ""}. Go ahead; no card shown.`,
    };
  }
  return deviceCardRequest(parsed.device, now?.askingDeviceId, await sources.language?.());
}

/** The card's closing words for the agent: it waits for the guardian. */
function cardShown(label: string): string {
  return (
    `The card to connect ${label} has been shown to the guardian. Whether they connected it ` +
    "or dismissed the card arrives as the next turn's prompt — do not call any further tools " +
    "or send another message until then."
  );
}

/** The connect card for a device kind. Its Connect opens the device's page,
 *  which the device's own app turns into its flow. */
function deviceCardRequest(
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

/** The connect card for a kind Rome connects itself. */
function oauthCardRequest(kind: OAuthProvider): ConnectCardAnswer {
  const label = connectCardLabel(kind);
  // Where this instance cannot start the kind's authorization, a card's
  // Connect could only fail: say why instead.
  const link = createRomeCloudOAuthStartUrl(kind);
  if (!link.available) {
    return {
      status: "answer",
      message:
        `${label} can't be connected from the chat on this instance: ${link.unavailableReason ?? "it is not set up"}. ` +
        `Tell the guardian, in a message, to connect ${label} in Settings › Connections.`,
    };
  }
  return {
    status: "card",
    props: { kind },
    noCard:
      "This conversation cannot show the connect card. Ask the guardian, in a message, " +
      `to connect ${label} in Settings › Connections, then wait for their reply.`,
    shown: cardShown(label),
  };
}

/**
 * What `connect_service` hands back for a request. Where a widget shows, the
 * turn waits on the connect card; `builtin: true` marks it as core's own,
 * which the drain checks against the tool that emitted it. Otherwise the
 * model asks the guardian in a message.
 */
export function connectCardToolOutput(request: ConnectCardAnswer, widgetsShow: boolean): unknown {
  if (request.status === "answer") return request.message;
  if (!widgetsShow) return request.noCard;
  return {
    pendingInteraction: true,
    appId: "core",
    render: {
      kind: "inline",
      componentId: CONNECT_CARD_ID,
      props: request.props,
      builtin: true,
    },
    message: request.shown,
  };
}

/** The connect card described as data, for the connection kind a stored
 *  card's props name, or null when they name none Rome connects. */
export function connectCardUiFromProps(props: unknown): WidgetUi | null {
  const { kind, label, title, summary, icon, device } = (props ?? {}) as {
    kind?: unknown;
    label?: unknown;
    title?: unknown;
    summary?: unknown;
    icon?: unknown;
    device?: unknown;
  };
  if (device === true && typeof kind === "string" && typeof label === "string") {
    // A card stored before the words came from the device names only its label.
    return connectCardUi(
      kind,
      label,
      true,
      {
        title: typeof title === "string" && title ? title : label,
        ...(typeof summary === "string" && summary ? { summary } : {}),
      },
      typeof icon === "string" ? icon : undefined,
    );
  }
  if (typeof kind !== "string" || !isOAuthProvider(kind)) return null;
  return connectCardUi(kind, connectCardLabel(kind));
}

export const CONNECT_CARD_ID = "connect-card";
