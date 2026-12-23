import type { RomeTool, RomeToolResult, WidgetDrawing } from "../agent/index.js";
import type { WidgetUi } from "@rome-os/app-runtime";
import {
  connectableKindNamed,
  connectableKinds,
  type ConnectCardRequest,
  connectCardToolOutput,
  kindCardRequest,
  kindCardUiFromProps,
  type KindSources,
} from "../connections/connect-card.js";
import { connectCardLabel } from "../connections/oauth/oauth-providers.js";
import {
  deviceCardRequest,
  deviceCardUiFromProps,
  type DeviceKind,
  deviceKinds,
  devicesWithOn,
} from "../device-abilities/connect-card.js";
import { devicesWith, sharedReason } from "../device-abilities/find.js";
import type { Device } from "../devices/devices.js";

/** The tool's name: the one way an agent asks the guardian to connect something. */
export const CONNECT_SERVICE_TOOL = "connect_service";

/** Names the tool had before. The Concierge's `connect_card` became this tool. */
export const CONNECT_SERVICE_FORMER_NAMES = ["connect_account", "connect_card"];

/**
 * A device kind's id is whatever its device chose, and an id such as `device`
 * reads as "connect a device", so the tool says what a device kind is and that
 * no card brings an offline device back.
 */
export const NOT_A_DEVICE =
  "A device kind turns on one capability, in the Rome app of a device that already reported it. " +
  "It never adds, pairs or wakes a device: when a device is offline, or a call says " +
  "that it is, show no card and ask the guardian to bring that device online.";

/**
 * The `kind` argument's description: the kinds Rome connects itself, and each
 * device kind with what its device says it lets Rome do. It names no state or
 * device, which change during a session while its tools stay the same.
 */
export function kindDescription(devices: readonly DeviceKind[], more = ""): string {
  const own = connectableKinds()
    .filter((kind) => kind !== "github_app")
    .map((kind) => `"${kind}" (${connectCardLabel(kind)})`)
    .join(", ");
  const base = `The kind of connection to connect: ${own}${more}. A name as Settings shows it, such as Gmail, works too.`;
  if (devices.length === 0) return base;
  const listed = devices
    .map((d) => `"${d.kind}" is ${d.label}${d.summary ? ` (${d.summary.replace(/\.$/, "")})` : ""}`)
    .join("; ");
  return `${base} Device kinds, each one capability a device reported: ${listed}.`;
}

/** What `connect_service` reads to answer one call. */
export interface ConnectServiceSources extends KindSources {
  /** The guardian's devices, read when a call names no kind Rome connects itself. */
  devices?: () => Promise<readonly Device[]>;
  /** The device the guardian asks from. A device kind it has is checked on it alone. */
  askingDeviceId?: () => string | undefined;
  /** The guardian's language, which a device card's words follow. */
  language?: () => Promise<string | null>;
}

/** The connect card for the kind `input` names, by its id or name in any case,
 *  or why there is none. */
export async function connectCardRequest(
  input: unknown,
  sources: ConnectServiceSources,
): Promise<ConnectCardRequest> {
  const raw = (input as { kind?: unknown } | null)?.kind;
  const name = typeof raw === "string" ? raw : "";
  const own = connectableKindNamed(name);
  if (own) return kindCardRequest(own, sources);

  const devices = (await sources.devices?.()) ?? [];
  const kinds = deviceKinds(devices);
  const wanted = name.trim().toLowerCase();
  const device =
    kinds.find(({ kind }) => kind === name) ??
    kinds.find(({ kind, label }) => [kind.toLowerCase(), label.toLowerCase()].includes(wanted));
  if (!device) {
    const all = [...connectableKinds(), ...kinds.map(({ kind }) => kind)];
    return {
      status: "refused",
      error: `kind must be one of ${all.map((kind) => `"${kind}"`).join(", ")}.`,
    };
  }
  // An ability that the asking device does not have, such as a computer's asked
  // for from a phone, is turned on elsewhere.
  const asking = sources.askingDeviceId?.();
  const having = devicesWith(devices, ({ id }) => id === device.kind);
  const onAsking = having.filter((each) => each.device.id === asking);
  const askingDeviceId = onAsking.length > 0 ? asking : undefined;
  const on = devicesWithOn(devices, device.kind, askingDeviceId);
  if (on.length > 0) {
    return {
      status: "answer",
      message: `${device.label} is already connected on ${on.join(", ")}. Go ahead; no card shown.`,
    };
  }
  const cardFor = askingDeviceId ? onAsking : having;
  const notAllowedOn =
    sharedReason(cardFor) === "not_allowed" ? cardFor.map((each) => each.device.name) : undefined;
  return deviceCardRequest(device, askingDeviceId, await sources.language?.(), notAllowedOn);
}

/** The connect card described as data, for the kind a stored card's props
 *  name, or null when they name none Rome connects. */
export function connectCardUiFromProps(props: unknown): WidgetUi | null {
  return deviceCardUiFromProps(props) ?? kindCardUiFromProps(props);
}

function textResult(text: string, isError = false): RomeToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/**
 * Answers one `connect_service` call for what Rome connects itself and the
 * device kinds: the card, or why there is none. `widgetsShow` says whether the
 * turn's place draws cards.
 */
export async function connectServiceCall(
  args: unknown,
  sources: ConnectServiceSources,
  widgetsShow: boolean,
): Promise<RomeToolResult> {
  const request = await connectCardRequest(args, sources);
  if (request.status === "refused") return textResult(request.error, true);
  const output = connectCardToolOutput(request, widgetsShow);
  return textResult(typeof output === "string" ? output : JSON.stringify(output));
}

/**
 * The card for a kind among `describedKinds`, or null for any other, for a
 * session whose own `connect_service` connects the rest (the Concierge's).
 */
export function deviceConnect(
  describedKinds: readonly DeviceKind[],
  sources: ConnectServiceSources,
  widgetsShow: boolean,
): (kind: string) => Promise<RomeToolResult | null> {
  return async (kind) => {
    // Only a device kind's own id: a name such as "Calendar" may be a
    // connector toolkit's too, which the session's own tool connects. A
    // toolkit is told apart by what the description named, so that connecting
    // one never waits for the devices.
    if (!describedKinds.some((device) => device.kind === kind)) return null;
    return connectServiceCall({ kind }, sources, widgetsShow);
  };
}

/**
 * `connect_service`, served with the session's own tools. Where the place
 * draws cards the turn waits on the connect card; elsewhere the model asks the
 * guardian to connect in Settings. A kind that already works shows no card and
 * the answer says so. A session with no speaker (a fork) keeps the tool, so its
 * catalog matches its source, and the handler refuses. A session whose own
 * tools carry `connect_service` (the Concierge's) gets none here.
 */
export function connectServiceTools(
  input: {
    widgets: WidgetDrawing;
    hasSpeaker: boolean;
    /** The device kinds the description names. */
    describedKinds?: readonly DeviceKind[];
  } & ConnectServiceSources,
): RomeTool[] {
  const widgetsShow = input.widgets === "card";
  const described = input.describedKinds ?? [];
  return [
    {
      name: CONNECT_SERVICE_TOOL,
      formerNames: CONNECT_SERVICE_FORMER_NAMES,
      endsTurn: widgetsShow,
      description: `Ask the guardian to connect an account of a kind Rome connects itself, such as GitHub, Gmail or Shopify, or a capability of one of their devices, such as Apple Health on an iPhone, through a card in the chat. Call it when a task needs one of these that the \`<connections>\` header does not show as connected, or a call answers \`connection_required\` with \`connect\` \`connect_service\`. It answers at once, with no card, when the kind already works. The card opens the provider's authorization page, or the device's own flow; whether the guardian connected it or dismissed the card comes back as the next turn. Never show the card again for a kind whose card the guardian just answered. Where no card shows, ask the guardian to connect it in Settings › Connections.${described.length > 0 ? ` ${NOT_A_DEVICE}` : ""}`,
      inputSchema: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: { type: "string", description: kindDescription(described) },
        },
      },
      handler: async (args) => {
        if (!input.hasSpeaker) {
          return textResult("connect_service is unavailable in a forked turn.", true);
        }
        return connectServiceCall(args, input, widgetsShow);
      },
    },
  ];
}
