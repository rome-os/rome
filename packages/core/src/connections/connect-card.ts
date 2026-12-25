import type { WidgetUi } from "@rome-os/app-runtime";
import {
  getEnabledOAuthProviders,
  githubConnectKind,
  isOAuthProvider,
  connectCardLabel,
  type OAuthProvider,
} from "./oauth/oauth-providers.js";
import { createRomeCloudOAuthStartUrl } from "./oauth/rome-cloud-oauth.js";

/** Delete once Shopify approves Rome OS (rome-os/rome#1179), with the same sentence in
 *  the dashboard (`inReview`) and in `connection-about.ts`. */
const SHOPIFY_IN_REVIEW =
  "Shopify is still reviewing Rome OS. Until it's approved, Rome OS can only connect development stores. ";

/**
 * The card that connects a connection kind Rome connects itself, such as
 * GitHub, described as data. Core owns it: its events go to core's handlers in
 * `api/routes/widget-events.ts`, which open the kind's authorization page and
 * answer the agent once the connection is working.
 */
export function connectCardUi(kind: string, kindLabel: string): WidgetUi {
  const context = { kind };
  return {
    components: [
      { id: "root", component: "Column", children: ["title", "note", "actions"] },
      { id: "title", component: "Text", text: `Connect ${kindLabel}`, variant: "h4" },
      {
        id: "note",
        component: "Text",
        text: `${kind === "shopify" ? SHOPIFY_IN_REVIEW : ""}Press Connect and authorize ${kindLabel} in the page that opens, then come back and press I've authorized.`,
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

/** The connection kinds the card connects: those Rome connects itself. */
export function connectableKinds(): OAuthProvider[] {
  return getEnabledOAuthProviders();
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
 * The kind Rome connects itself that `name` means, or undefined for none. A
 * kind may be named by its id, by the name its card shows ("Gmail"), or by its
 * connector toolkit ("outlook"), in any case. GitHub's two connections are both
 * named `github`, and the card picks the one to connect.
 */
export function connectableKindNamed(name: string): OAuthProvider | undefined {
  const kinds = connectableKinds();
  const wanted = name.trim().toLowerCase();
  if (!wanted) return undefined;
  const kind =
    kinds.find((each) => each === wanted) ??
    (KIND_ALIASES[wanted] && kinds.includes(KIND_ALIASES[wanted])
      ? KIND_ALIASES[wanted]
      : undefined) ??
    kinds.find((each) => connectCardLabel(each).toLowerCase() === wanted);
  return kind === "github_app" && wanted !== "github_app" ? "github" : kind;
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

/** What says how the connections Rome has of a kind stand now. */
export interface KindSources {
  /** Whether a connection of `kind` gives Rome access, working or broken. */
  connected?: (kind: string) => boolean;
  /** How the connections of `kind` stand now: `broken` when one is, else `working` when one works, else null. */
  kindState?: (kind: string) => "working" | "broken" | null;
}

/** The connect card for a kind Rome connects itself, or why there is none. */
export function kindCardRequest(named: OAuthProvider, sources: KindSources): ConnectCardAnswer {
  // GitHub connects through Rome's GitHub App, as Settings offers it first.
  const kind =
    named === "github"
      ? githubConnectKind({
          oauthConnected: sources.connected?.("github") ?? false,
          appOffered: connectableKinds().includes("github_app"),
          appBroken: sources.kindState?.("github_app") === "broken",
        })
      : named;
  // A kind that already works needs no card; a broken one gets the card
  // that connects it again.
  if (sources.kindState?.(kind) === "working") {
    return {
      status: "answer",
      message: `${connectCardLabel(kind)} is already connected. Go ahead; no card shown. ${ANOTHER_ACCOUNT}`,
    };
  }
  return oauthCardRequest(kind);
}

/** For an agent whose person asked for one more account of a connected service. */
export const ANOTHER_ACCOUNT =
  "If they want another account of it: Settings › Connections shows Add account where the service takes several.";

/** The card's closing words for the agent: it waits for the guardian. */
export function cardShown(label: string): string {
  return (
    `The card to connect ${label} has been shown to the guardian. Whether they connected it ` +
    "or dismissed the card arrives as the next turn's prompt — do not call any further tools " +
    "or send another message until then."
  );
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

/** The connect card described as data, for the kind a stored card's props name,
 *  or null when they name none Rome connects itself. */
export function kindCardUiFromProps(props: unknown): WidgetUi | null {
  const { kind } = (props ?? {}) as { kind?: unknown };
  if (typeof kind !== "string" || !isOAuthProvider(kind)) return null;
  return connectCardUi(kind, connectCardLabel(kind));
}

export const CONNECT_CARD_ID = "connect-card";
