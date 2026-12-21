// The one answer every action gives when the service it needs is not
// connected, or its connection no longer works: `connection_required` with a
// JSON object an agent, and later Rome itself, can read the same way whatever
// the service. It follows the action's own error code, which the callers that
// match on it keep reading (`gmail_not_connected:`, `outlook_connection_broken:`):
//
//   gmail_not_connected: connection_required {"kind":"google","service":"Gmail","state":"not_connected","connect":"connect_service"} Gmail is not connected. …
//
// The `<connections>` header an agent reads is a hint from the start of its
// turn; this answer is what counts (docs/design/connections.md, Connection required).
// The Connector app writes the same form for its Composio toolkits.

export const CONNECTION_REQUIRED = "connection_required";

/** What a service needs before the call can work. */
export interface ConnectionRequired {
  /** What `connect_service` takes for it, or the connector toolkit's slug. */
  kind: string;
  /** Its name as Settings shows it. */
  service: string;
  /** `not_connected`, `broken` (access ended), or `missing_scope` (connected without a permission the call needs). */
  state: "not_connected" | "broken" | "missing_scope";
  /**
   * How it gets connected: `connect_service` shows a card, `settings` is the
   * guardian's step in Settings → Connections, `connector_connect` is
   * `connector:connector_connect` for a Composio toolkit.
   */
  connect: "connect_service" | "settings" | "connector_connect";
}

/** The words that say what to do, after the object. */
function whatToDo(required: ConnectionRequired): string {
  const { kind, service, state, connect } = required;
  const stands =
    state === "not_connected"
      ? `${service} is not connected.`
      : state === "broken"
        ? `${service} needs reconnecting.`
        : `${service} is connected without a permission this needs.`;
  switch (connect) {
    case "connect_service":
      return `${stands} Call the connect_service tool with ${JSON.stringify({ kind })}, then retry once it is connected; where no card shows, ask the guardian to connect ${service} in Settings → Connections.`;
    case "connector_connect":
      return `${stands} Call connector:connector_connect with toolkit "${kind}" first, then retry.`;
    default:
      return `${stands} Ask the guardian to ${state === "not_connected" ? "connect" : "reconnect"} ${service} in Settings → Connections.`;
  }
}

/**
 * The error an action answers when `required` stands in its way. `code` is the
 * action's own error code, which goes first; `detail` adds what only that
 * action knows, after the rest.
 */
export function connectionRequiredError(
  code: string,
  required: ConnectionRequired,
  detail?: string,
): string {
  const object = JSON.stringify({
    kind: required.kind,
    service: required.service,
    state: required.state,
    connect: required.connect,
  });
  return [`${code}: ${CONNECTION_REQUIRED} ${object} ${whatToDo(required)}`, detail]
    .filter(Boolean)
    .join(" ");
}

const STATES = new Set(["not_connected", "broken", "missing_scope"]);
const CONNECTS = new Set(["connect_service", "settings", "connector_connect"]);

/** The `connection_required` an error carries, or null when it carries none. */
export function parseConnectionRequired(text: unknown): ConnectionRequired | null {
  if (typeof text !== "string") return null;
  const at = text.indexOf(`${CONNECTION_REQUIRED} {`);
  if (at === -1) return null;
  const start = at + CONNECTION_REQUIRED.length + 1;
  const end = text.indexOf("}", start);
  if (end === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const { kind, service, state, connect } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof kind !== "string" || !kind || typeof service !== "string") return null;
  if (typeof state !== "string" || !STATES.has(state)) return null;
  if (typeof connect !== "string" || !CONNECTS.has(connect)) return null;
  return {
    kind,
    service,
    state: state as ConnectionRequired["state"],
    connect: connect as ConnectionRequired["connect"],
  };
}
