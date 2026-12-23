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
import { connectCardLabel, type OAuthProvider } from "../connections/oauth/oauth-providers.js";
import {
  deviceCardRequest,
  deviceCardUiFromProps,
  type DeviceKind,
  type DeviceKindState,
} from "../device-abilities/connect-card.js";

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
  "It never adds, pairs or wakes a device: when a device is offline or a call to it answers " +
  "`target_unavailable`, show no card and ask the guardian to bring that device online.";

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
  /** The device kinds devices reported. */
  devices?: readonly DeviceKind[];
  /** How a device kind stands for the turn that asks, on its asking device alone when it has one. */
  deviceState?: (kind: string) => DeviceKindState | undefined;
  /** The guardian's language, which a device card's words follow. */
  language?: () => Promise<string | null>;
}

/**
 * The kind `connect_service` was asked for, or why it can't connect it: one
 * Rome connects itself, or a device kind, by its id or name in any case.
 */
export function parseConnectServiceInput(
  input: unknown,
  devices: readonly DeviceKind[] = [],
):
  | { ok: true; kind: OAuthProvider; device?: undefined }
  | { ok: true; kind: string; device: DeviceKind }
  | { ok: false; error: string } {
  const raw = (input as { kind?: unknown } | null)?.kind;
  const name = typeof raw === "string" ? raw : "";
  const exact = devices.find((d) => d.kind === name);
  if (exact) return { ok: true, kind: exact.kind, device: exact };
  const kind = connectableKindNamed(name);
  if (kind) return { ok: true, kind };
  const wanted = name.trim().toLowerCase();
  const device =
    wanted &&
    devices.find((d) => d.kind.toLowerCase() === wanted || d.label.toLowerCase() === wanted);
  if (device) return { ok: true, kind: device.kind, device };
  const all = [...connectableKinds(), ...devices.map((d) => d.kind)];
  return { ok: false, error: `kind must be one of ${all.map((k) => `"${k}"`).join(", ")}.` };
}

/** The connect card for the kind `input` names, or why there is none. */
export async function connectCardRequest(
  input: unknown,
  sources: ConnectServiceSources,
): Promise<ConnectCardRequest> {
  const parsed = parseConnectServiceInput(input, sources.devices);
  if (!parsed.ok) return { status: "refused", error: parsed.error };
  if (!parsed.device) return kindCardRequest(parsed.kind, sources);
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
 * The card for a device kind `kind` names, or null when it names none, for a
 * session whose own `connect_service` connects the rest (the Concierge's).
 */
export function deviceConnect(
  sources: ConnectServiceSources,
  widgetsShow: boolean,
): (kind: string) => Promise<RomeToolResult | null> {
  return async (kind) => {
    // Only a device kind's own id: a name such as "Calendar" may be a
    // connector toolkit's too, which the session's own tool connects.
    const parsed = parseConnectServiceInput({ kind }, sources.devices ?? []);
    if (!parsed.ok || !parsed.device || parsed.device.kind !== kind) return null;
    return connectServiceCall({ kind: parsed.kind }, sources, widgetsShow);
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
  input: { widgets: WidgetDrawing; hasSpeaker: boolean } & ConnectServiceSources,
): RomeTool[] {
  const widgetsShow = input.widgets === "card";
  const devices = input.devices ?? [];
  return [
    {
      name: CONNECT_SERVICE_TOOL,
      formerNames: CONNECT_SERVICE_FORMER_NAMES,
      endsTurn: widgetsShow,
      description: `Ask the guardian to connect an account of a kind Rome connects itself, such as GitHub, Gmail or Shopify, or a capability of one of their devices, such as Apple Health on an iPhone, through a card in the chat. Call it when a task needs one of these that the \`<connections>\` header does not show as connected, or a call answers \`connection_required\` with \`connect\` \`connect_service\`. It answers at once, with no card, when the kind already works. The card opens the provider's authorization page, or the device's own flow; whether the guardian connected it or dismissed the card comes back as the next turn. Never show the card again for a kind whose card the guardian just answered. Where no card shows, ask the guardian to connect it in Settings › Connections.${devices.length > 0 ? ` ${NOT_A_DEVICE}` : ""}`,
      inputSchema: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: { type: "string", description: kindDescription(devices) },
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
