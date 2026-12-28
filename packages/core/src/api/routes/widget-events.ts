import { isWidgetAppPath } from "@rome-os/app-runtime";
import { Effect } from "effect";
import { type Context, Hono } from "hono";
import { currentChatOwner, currentSessionActor, memberEmail } from "../../access/session-actor.js";
import { isRetiredSuggestionCard, retiredCardText } from "../../concierge/connection-intros.js";
import type { WebChatRepository } from "../../webchat/repository.js";
import { privateOwnerOf } from "../../webchat/privacy.js";
import { getExternalRequestOrigin } from "../../lib/request-origin.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import { returnOriginOf } from "../../lib/return-origin.js";
import { deviceConnectPath } from "../../device-abilities/connect-card.js";
import { devicesWith, sharedReason } from "../../device-abilities/find.js";
import {
  COMMIT_CREDIT_CARD_ID,
  type CommitCreditCardPort,
  LINKED_ANSWER,
  NEVER_ANSWER,
  NOT_THIS_TIME_ANSWER,
} from "../../commit-credit/card.js";
import type { SetupStartOutcome } from "../../connections/index.js";
import { ASKING_DEVICE_HEADER } from "../../apps/actions/asking-device.js";
import type { Devices } from "../../devices/devices.js";
import { DECLINED_LOCATION, sharedLocationAnswer } from "../../webchat/location-card.js";
import {
  DECLINE_LOCATION_EVENT,
  LOCATION_CARD_ID,
  SHARE_LOCATION_EVENT,
} from "@rome/api-types/location-card";

/** What core's own widget makes of one of its events: an answer for the agent
 *  waiting on it, a link for the client to open, or neither, which leaves the
 *  widget open. A Response is sent as it is, such as a refusal. */
type CoreReply = { answer: unknown } | { open: string } | { ok: true } | Response;

/** A refusal as a Response. `Response.json()` cannot make it: Rome's web server
 *  replaces the global `Response`, and what `Response.json()` returns then
 *  fails `instanceof Response`, by which the callers here tell a refusal. */
export function refusal(body: { error: string }, init: { status: number }): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json" },
  });
}

/** What a core handler may read while it decides. */
interface CoreIo {
  /** The connections, as `GET /api/connections` lists them to the caller. */
  connections(): Promise<ConnectionStatus[]>;
  /** Whether the ability is on: on the device the card was raised for, else on
   *  any device. */
  abilityIsOn(ability: string): boolean;
  /** Whether the systems of the same devices refuse the ability. Asks Rome Cloud,
   *  so it can take a few seconds. */
  systemRefuses(ability: string): Promise<boolean>;
  /** The origin the caller reached Rome at, for turning a path into a link. */
  origin: string;
  /** The props core stored with the widget, which a client cannot change. */
  props: Record<string, unknown>;
  /** Starts a connection's setup, as the Connections page's Connect does. */
  startSetup(request: SetupStartRequest): Promise<SetupStartOutcome>;
  /** Whether the event came from this instance's own pages, which the setup
   *  route asks of a request too. */
  sameOrigin: boolean;
  /** The email of a member who sent the event; none for the guardian. */
  memberEmail: () => Promise<string | undefined>;
  /** The message that holds the widget. */
  widgetId: string;
  /** Whether the dashboard in a browser sent the event: it names the page's
   *  origin, which the phone apps and the Mac app, whose links open in the
   *  system browser, never do. */
  fromBrowser: boolean;
  /** What the card that asks before a member's commit reads. */
  commitCredit?: CommitCreditCardPort;
}

/** What a setup start names: as `POST /api/connections/:idOrKind/grants/:grant/setup` takes it. */
export interface SetupStartRequest {
  idOrKind: string;
  grant: string;
  force?: boolean;
  /** The dashboard origin the card was pressed on, as the setup route takes it. */
  returnOrigin?: string;
  /** The chat the card is in, where Rome tells of the connect once it lands. */
  fromChat?: string;
}

type CoreHandler = (context: Record<string, unknown>, io: CoreIo) => Promise<CoreReply>;

/** A connection as `GET /api/connections` lists it, in the fields the connect
 *  card reads. */
interface ConnectionStatus {
  /** Null for a kind the guardian never connected. */
  id: string | null;
  connectionKind: string;
  grants: Record<string, unknown>;
  kindLabel?: string;
  state: "working" | "broken" | null;
  connect: { url: string | null; available: boolean; unavailableReason: string | null } | null;
}

/** Whether a kind is connected, with no account that needs reconnecting. */
const allWork = (ofKind: readonly ConnectionStatus[]) =>
  ofKind.some((c) => c.state === "working") && !ofKind.some((c) => c.state === "broken");

/**
 * The setup the Connections page's button starts for a kind that does not
 * work: Reconnect on a broken connection, which starts afresh, else Connect on
 * the kind, or on the one connection it lists. Null when no listing names a grant.
 */
function setupTarget(ofKind: readonly ConnectionStatus[]): SetupStartRequest | null {
  const chosen =
    ofKind.find((c) => c.state === "broken") ?? ofKind.find((c) => c.id === null) ?? ofKind[0];
  const grant = chosen ? Object.keys(chosen.grants ?? {})[0] : undefined;
  if (!chosen || !grant) return null;
  return {
    idOrKind: chosen.id ?? chosen.connectionKind,
    grant,
    force: chosen.state === "broken",
  };
}

/**
 * The widgets core owns, by kind, and how each handles its events. The question
 * card's Send answers the agent with what was picked and typed, and its Dismiss
 * declines. The connect card's Connect starts the setup the Connections page
 * starts and opens its authorization page, or answers at once when the
 * connection is working; its
 * Check answers once the connection is working; its Dismiss declines. For a
 * device kind, Connect opens the device's page, which the device's own app
 * turns into its flow, and Check asks whether the ability is on. Core
 * turns the answer into what the agent reads when the turn starts.
 */
const CORE_WIDGETS: Record<string, Record<string, CoreHandler>> = {
  "question-card": {
    send: async (context) => ({ answer: context }),
    dismiss: async () => ({ answer: { dismissed: true } }),
  },
  "connect-card": {
    connect: async (context, io) => {
      const kind = String(io.props.kind ?? context.kind ?? "");
      if (io.props.device === true) {
        if (io.abilityIsOn(kind)) return { answer: { kind, status: "connected" } };
        return { open: deviceConnectPath(kind) };
      }
      const ofKind = (await io.connections()).filter((c) => c.connectionKind === kind);
      if (allWork(ofKind)) return { answer: { kind, status: "connected" } };
      // A kind can list more than one connection; any one with a link starts it.
      const connect = ofKind.find((c) => c.connect?.available && c.connect.url)?.connect;
      if (!connect?.url) {
        const reason =
          ofKind.find((c) => c.connect?.unavailableReason)?.connect?.unavailableReason ??
          `${kind} can't be connected from the chat on this instance.`;
        return refusal({ error: reason }, { status: 409 });
      }
      // Shopify asks which store on its own install page, which the
      // Connections page's Connect opens too.
      if (kind === "shopify") return { open: connect.url };
      if (!io.sameOrigin) {
        return refusal({ error: "Cross-site requests are not allowed." }, { status: 403 });
      }
      const target = setupTarget(ofKind);
      if (!target) {
        return refusal({ error: `Connect ${kind} in Settings › Connections.` }, { status: 409 });
      }
      const outcome = await io.startSetup(target);
      if (outcome.status === "refused") {
        return refusal({ error: outcome.error }, { status: outcome.code });
      }
      const { state } = outcome.started;
      if (state.status === "awaiting-redirect") return { open: state.url };
      if (state.status === "done") return { answer: { kind, status: "connected" } };
      const label = ofKind[0]?.kindLabel ?? kind;
      return refusal(
        {
          error:
            state.status === "failed"
              ? state.reason
              : `Finish connecting ${label} in Settings › Connections.`,
        },
        { status: 409 },
      );
    },
    check: async (context, io) => {
      const kind = String(io.props.kind ?? context.kind ?? "");
      if (io.props.device === true) {
        if (io.abilityIsOn(kind)) return { answer: { kind, status: "connected" } };
        const label = typeof io.props.label === "string" ? io.props.label : kind;
        return refusal(
          {
            error: (await io.systemRefuses(kind))
              ? `${label} isn't connected yet. Allow it in the device's own settings, then try again.`
              : `${label} isn't connected yet. Connect it on your device, then try again.`,
          },
          { status: 409 },
        );
      }
      const connections = (await io.connections()).filter((c) => c.connectionKind === kind);
      if (allWork(connections)) return { answer: { kind, status: "connected" } };
      // Pressed before the authorization landed: say so, so the press shows.
      const label = connections[0]?.kindLabel ?? kind;
      return refusal(
        {
          error: connections.some((c) => c.state === "working")
            ? `One ${label} account still needs reconnecting. Sign in to that account, then try again.`
            : `${label} isn't connected yet. Finish authorizing, then try again.`,
        },
        { status: 409 },
      );
    },
    dismiss: async (context) => ({ answer: { kind: context.kind, dismissed: true } }),
  },
  // Link GitHub opens the page Settings → Team opens; the member's return
  // from it sends `check` for them (commit-credit/wiring.ts). Not this time
  // and Never answer without a link; Never also records it.
  [COMMIT_CREDIT_CARD_ID]: {
    connect: async (_context, io) => {
      if (!io.sameOrigin) {
        return refusal({ error: "Cross-site requests are not allowed." }, { status: 403 });
      }
      const asked = await askedMember(io);
      if (asked instanceof Response) return asked;
      // Linked already, as on a press after a restart lost the wait.
      if (await asked.port.linked(asked.personId)) return { answer: LINKED_ANSWER };
      // A phone app or the Mac app opens links in the system browser, where
      // GitHub's return would find no Rome session: Settings → Team there
      // signs them in, and the link they make there answers this card.
      if (!io.fromBrowser) {
        const settings = asked.port.settings(asked.personId, io.widgetId);
        if (settings) return { open: settings };
      }
      const started = await asked.port.start(asked.personId, io.widgetId);
      if ("url" in started) return { open: started.url };
      if ("linked" in started) return { answer: LINKED_ANSWER };
      return refusal({ error: started.error }, { status: started.status });
    },
    check: async (_context, io) => {
      const asked = await askedMember(io);
      if (asked instanceof Response) return asked;
      if (await asked.port.linked(asked.personId)) return { answer: LINKED_ANSWER };
      return refusal(
        { error: "Your GitHub account isn't linked yet. Finish on GitHub, then try again." },
        { status: 409 },
      );
    },
    dismiss: async (_context, io) => {
      const asked = await unlinkedMember(io);
      if (asked instanceof Response) return asked;
      return { answer: NOT_THIS_TIME_ANSWER };
    },
    never: async (_context, io) => {
      // Never is kept, as Settings → Team's switch is.
      if (!io.sameOrigin) {
        return refusal({ error: "Cross-site requests are not allowed." }, { status: 403 });
      }
      const asked = await unlinkedMember(io);
      if (asked instanceof Response) return asked;
      await asked.port.decline(asked.personId);
      return { answer: NEVER_ANSWER };
    },
  },
  // Share carries the position the client read from the device; Not now declines.
  [LOCATION_CARD_ID]: {
    [SHARE_LOCATION_EVENT]: async (context, io) => {
      const shared = sharedLocationAnswer(context);
      if (!shared) return refusal({ error: "No location was sent." }, { status: 400 });
      // Only a press shares. A client built when cards could share by
      // themselves may still send one; it records nothing, and the client
      // shows Share and Not now.
      if (context.auto === true) {
        return refusal({ error: "Only a press shares a location." }, { status: 409 });
      }
      // A share is the location of whoever pressed it.
      const email = await io.memberEmail();
      return { answer: { ...shared, ...(email ? { sharedBy: email } : {}) } };
    },
    [DECLINE_LOCATION_EVENT]: async () => ({ answer: DECLINED_LOCATION }),
  },
};

/** The member a commit-credit card asks, when they pressed it themselves:
 *  whoever answers names the author of the work's commits. */
async function askedMember(
  io: CoreIo,
): Promise<{ port: CommitCreditCardPort; personId: string } | Response> {
  const personId = typeof io.props.personId === "string" ? io.props.personId : "";
  if (!io.commitCredit) {
    return refusal({ error: "Link GitHub in Settings → Team." }, { status: 409 });
  }
  if (!personId || (await io.commitCredit.presser()) !== personId) {
    return refusal({ error: "Only the person this card asks can answer it." }, { status: 403 });
  }
  return { port: io.commitCredit, personId };
}

/** The member a commit-credit card asks, when they pressed it themselves and
 *  have not linked their account: git names a linked member whatever the
 *  card says. */
async function unlinkedMember(
  io: CoreIo,
): Promise<{ port: CommitCreditCardPort; personId: string } | Response> {
  const asked = await askedMember(io);
  if (asked instanceof Response) return asked;
  if (await asked.port.linked(asked.personId)) {
    return refusal(
      {
        error:
          "Your GitHub account is linked, so commits carry your name. Press Link GitHub to go on, or change it in Settings → Team.",
      },
      { status: 409 },
    );
  }
  return asked;
}

/** Set on the env of a turn the widget route starts, which a client cannot
 *  set: only this route answers an app's widget the agent waits on. */
const WIDGET_EVENT = Symbol.for("rome.widget-event");

/** Whether a request came through the widget route, from `c.env`. */
export function cameThroughWidgetEvent(env: unknown): boolean {
  return isObject(env) && (env as Record<symbol, unknown>)[WIDGET_EVENT] === true;
}

/** A link a client may open: https, or a page of this instance. */
function vetLink(link: unknown, origin: string): string | undefined {
  if (typeof link !== "string") return undefined;
  try {
    const url = new URL(link, origin);
    return url.protocol === "https:" || url.origin === origin ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** The names a question card stored before its events were its own. */
/**
 * Events a core card takes with no button for them: a device's connect card
 * gets `check` from the device's app once its flow ends, and the commit-credit
 * card gets it from Rome once the member is back from GitHub.
 */
const CORE_UNSHOWN_EVENTS: Record<string, readonly string[]> = {
  "connect-card": ["check"],
  [COMMIT_CREDIT_CARD_ID]: ["check"],
};

const STORED_EVENT_NAMES: Record<string, string> = {
  "rome:answer": "send",
  "rome:dismiss": "dismiss",
};

/** A widget as a chat stores it: one message whose one part is the widget. */
interface StoredWidget {
  chatId: string;
  toolUseId: string;
  appId: string;
  /** The kind of a widget core owns, such as `question-card`. */
  componentId?: string;
  /** The props core stored with a widget it owns. */
  props: Record<string, unknown>;
  components: unknown[];
  waits: boolean;
}

export interface WidgetEventDeps {
  webchatRepo: Pick<
    WebChatRepository,
    "widgetMessage" | "getSession" | "getMessages" | "askingDeviceOf"
  >;
  /** Hands a request to Rome's own API, as if the caller had sent it there.
   *  `env` is the incoming request's, so the caller resolves the same way. */
  forward: (request: Request, env: unknown) => Response | Promise<Response>;
  /** Whose share-location cards the caller answers. */
  callerOwner?: () => Promise<string | null>;
  /** A member caller's email, which a location they share is recorded under. */
  callerEmail?: () => Promise<string | undefined>;
  /** Starts a connection's setup: the operation behind the Connections page's
   *  Connect. Absent, the connect card's Connect starts none and says so. */
  startSetup?: (request: SetupStartRequest) => Promise<SetupStartOutcome>;
  /** Which abilities are on, for a device's connect card. Absent, none is. */
  devices?: Pick<Devices, "tools" | "list">;
  /** The guardian's language, which a refusal is written in. */
  language?: () => Promise<string | null>;
  /**
   * Admits a visitor to app `appId`'s visitor chat (api/routes/visitor-chat.ts),
   * answering the chat, or the refusal to send. Absent, a visitor answers no card.
   */
  admitVisitor?: (appId: string) => Promise<{ chatId: string } | Response>;
  /** What the card that asks before a member's commit reads. Absent,
   *  its Link GitHub points to Settings → Team. */
  commitCredit?: CommitCreditCardPort;
}

/**
 * Where a client (the web dashboard or the iOS app) sends every event a widget
 * fires. A widget is a message of its own, so its id is the message's id.
 * Core finds it, checks that the widget declares the event, then hands the
 * event to the widget's owner: an app's
 * widget calls the app at `/api/apps/<app id>/<event>`; a widget core owns,
 * such as the question card, is handled here, and its answer becomes a turn in
 * the chat. The client only sends the event; it never decides what it means.
 */
export function widgetEventRoutes(deps: WidgetEventDeps): Hono {
  const app = new Hono();
  const callerOwner = deps.callerOwner ?? currentChatOwner;
  const callerEmail = deps.callerEmail ?? (async () => memberEmail(await currentSessionActor()));
  /** The cards whose answer is on its way to their chat. */
  const answering = new Set<string>();

  // A visitor answers the agent's question cards in their visitor chat, and
  // no other widget: an app's own cards show them their text.
  app.post("/visitor-chat/:appId/widgets/:id/events", async (c) => {
    if (!deps.admitVisitor) return c.json({ error: "No widget with this id" }, 404);
    const appId = c.req.param("appId");
    const admitted = await deps.admitVisitor(appId);
    if (admitted instanceof Response) return admitted;
    return handleEvent(c, c.req.param("id"), { appId, chatId: admitted.chatId });
  });

  app.post("/chat/widgets/:id/events", (c) => handleEvent(c, c.req.param("id")));

  async function handleEvent(
    c: Context,
    widgetId: string,
    visitor?: { appId: string; chatId: string },
  ): Promise<Response> {
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      context?: unknown;
      returnOrigin?: unknown;
      turn?: unknown;
    } | null;
    const name = typeof body?.name === "string" ? body.name : "";
    const context = isObject(body?.context) ? body.context : {};

    const message = await deps.webchatRepo.widgetMessage(widgetId);
    if (!message) return c.json({ error: "No widget with this id" }, 404);
    const widget = readWidget(message.chatId, message.content);
    if (!widget || (visitor && message.chatId !== visitor.chatId)) {
      return c.json({ error: "No widget with this id" }, 404);
    }
    if (visitor && (widget.appId !== "core" || widget.componentId !== "question-card")) {
      return c.json({ error: "This widget takes no event here" }, 400);
    }
    // A share-location card stays its chat's owner's: the position it takes is
    // read as theirs, and a client may answer it without being asked.
    if (widget.componentId === LOCATION_CARD_ID) {
      const owner = privateOwnerOf(await deps.webchatRepo.getSession(message.chatId));
      if (owner !== null && owner !== (await callerOwner())) {
        return c.json({ error: "No widget with this id" }, 404);
      }
    }
    const unshown =
      widget.appId === "core" && CORE_UNSHOWN_EVENTS[widget.componentId ?? ""]?.includes(name);
    if (!eventNames(widget.components).has(name) && !unshown) {
      return c.json({ error: "This widget declares no such event" }, 400);
    }

    // A card the agent waits on takes events only while it waits: an answered
    // card's event would reach its owner again, and could repeat what it did.
    if (widget.waits && !(await stillWaits(message.chatId, widget.toolUseId, widgetId))) {
      return c.json({ error: "This card was already answered" }, 400);
    }

    const headers = new Headers(c.req.raw.headers);
    headers.set("content-type", "application/json");
    headers.delete("content-length");
    // The turn an answer starts asks the device the guardian pressed it on,
    // else the device a core card was raised for, else the one the chat was
    // last handed work from, so the read after connecting goes to that device.
    if (!headers.has(ASKING_DEVICE_HEADER)) {
      const deviceId =
        (widget.appId === "core" && typeof widget.props.deviceId === "string"
          ? widget.props.deviceId
          : null) ?? (await deps.webchatRepo.askingDeviceOf(message.chatId));
      if (deviceId) headers.set(ASKING_DEVICE_HEADER, deviceId);
    }
    // A visitor's answer goes in through the visitor chat's own door.
    const turnsPath = visitor
      ? `/api/visitor-chat/${encodeURIComponent(visitor.appId)}/turns`
      : `/api/chat/sessions/${encodeURIComponent(widget.chatId)}/turns`;
    const to = (path: string, json: unknown) =>
      deps.forward(
        new Request(new URL(path, c.req.url), {
          method: "POST",
          headers,
          body: JSON.stringify(json),
        }),
        { ...(isObject(c.env) ? c.env : {}), [WIDGET_EVENT]: true },
      );

    // Older chats still hold these cards, open, with their buttons.
    if (widget.appId === "core" && isRetiredSuggestionCard(widget.toolUseId)) {
      const language = (await deps.language?.().catch(() => null)) ?? null;
      return c.json({ error: retiredCardText(language) }, 410);
    }
    if (widget.appId === "core") {
      const handle = CORE_WIDGETS[widget.componentId ?? ""]?.[STORED_EVENT_NAMES[name] ?? name];
      if (!handle) return c.json({ error: "This widget declares no such event" }, 400);
      if (!widget.waits) return c.json({ error: "The agent does not wait on this widget" }, 400);
      // The origin the guardian reached Rome at, which a link to a page of
      // this instance joins.
      const origin = getExternalRequestOrigin(c.req.raw).origin;
      const reply = await handle(context, {
        origin,
        props: widget.props,
        startSetup: async (request) => {
          const returnOrigin = returnOriginOf(c.req.header("origin"), body?.returnOrigin);
          return deps.startSetup
            ? deps.startSetup({
                ...request,
                ...(returnOrigin ? { returnOrigin } : {}),
                fromChat: message.chatId,
              })
            : { status: "refused", code: 409, error: "Connect it in Settings › Connections." };
        },
        sameOrigin: isSameOriginMutationRequest(c.req.raw),
        memberEmail: callerEmail,
        widgetId,
        fromBrowser: typeof body?.returnOrigin === "string",
        ...(deps.commitCredit ? { commitCredit: deps.commitCredit } : {}),
        connections: async () => {
          const res = await deps.forward(
            new Request(new URL("/api/connections", c.req.url), { headers }),
            c.env,
          );
          const listed = (await res.json().catch(() => null)) as {
            connections?: ConnectionStatus[];
          } | null;
          return res.ok ? (listed?.connections ?? []) : [];
        },
        abilityIsOn: (ability) => {
          const { deviceId } = widget.props;
          return Effect.runSync(deps.devices?.tools() ?? Effect.succeed([])).some(
            (tool) =>
              tool.ability === ability &&
              (typeof deviceId !== "string" ||
                tool.devices.some(({ device }) => device === deviceId)),
          );
        },
        systemRefuses: async (ability) => {
          const { deviceId } = widget.props;
          const listed = await Effect.runPromise(deps.devices?.list() ?? Effect.succeed([]));
          const having = devicesWith(listed, ({ id }) => id === ability).filter(
            ({ device }) => typeof deviceId !== "string" || device.id === deviceId,
          );
          return sharedReason(having) === "not_allowed";
        },
      });
      if (reply instanceof Response) return reply;
      if ("answer" in reply) {
        return answer(to, turnsPath, widget, widgetId, reply.answer, body?.turn);
      }
      if ("open" in reply) {
        const open = vetLink(reply.open, origin);
        return c.json(open ? { open } : {});
      }
      return c.json({});
    }
    if (!isWidgetAppPath(name)) return c.json({ error: "The event is not a path in the app" }, 400);
    const reply = await to(`/api/apps/${encodeURIComponent(widget.appId)}/${name}`, context);
    const said = (await reply.json().catch(() => null)) as {
      answer?: unknown;
      open?: unknown;
      error?: unknown;
      message?: unknown;
    } | null;
    // A refusal tells the guardian why, in the app's words, under the field
    // every client reads.
    if (!reply.ok) {
      const why = [said?.message, said?.error].find((v) => typeof v === "string" && v !== "");
      return c.json({ error: why ?? "The app could not do that." }, reply.status as never);
    }
    // An app's widget the agent waits on answers it when the app's reply says
    // so; the answer is labelled as the app's, never as the guardian's words.
    if (widget.waits && said?.answer !== undefined) {
      // An answer that declines is a dismissal, as every dismissal is read.
      const declined = isObject(said.answer) && said.answer.dismissed === true;
      return answer(
        to,
        turnsPath,
        widget,
        widgetId,
        { ...(declined ? { dismissed: true } : {}), from: widget.appId, value: said.answer },
        body?.turn,
      );
    }
    // Core writes what the client reads: whether the agent was answered and a
    // link to open, never a field of the app's own.
    // The origin the guardian reached Rome at, which a relative link joins.
    const open = vetLink(said?.open, getExternalRequestOrigin(c.req.raw).origin);
    return c.json(open ? { open } : {});
  }

  /** Whether the card in message `widgetId` is still the open one for its
   *  tool-use id: no answer has followed it. */
  async function stillWaits(chatId: string, toolUseId: string, widgetId: string) {
    let open: string | undefined;
    for (const message of await deps.webchatRepo.getMessages(chatId)) {
      if (message.inputState === "cancelled") continue;
      let parts: unknown;
      try {
        parts = JSON.parse(message.content);
      } catch {
        continue;
      }
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!isObject(part) || part.toolUseId !== toolUseId) continue;
        if (part.type === "pending_interaction" && message.role === "assistant") open = message.id;
        if (part.type === "interaction_result" && message.role === "user") {
          if (part.messageId === undefined || part.messageId === open) open = undefined;
        }
      }
    }
    return open === widgetId;
  }

  /**
   * Answers the agent waiting on `widget` with `output`, as a turn in its chat
   * that carries the chat's own turn fields (persona, reasoning effort,
   * workspace), which the client sends with every event. The reply says
   * `answered: true`, so a client locks the widget without knowing why.
   */
  async function answer(
    to: (path: string, json: unknown) => Response | Promise<Response>,
    turnsPath: string,
    widget: StoredWidget,
    widgetId: string,
    output: unknown,
    turnFields: unknown,
  ) {
    // Two clients can press the same card at once: the first answer wins,
    // and the other is refused until the chat has stored the first.
    if (answering.has(widgetId)) {
      return refusal({ error: "This card was already answered" }, { status: 400 });
    }
    answering.add(widgetId);
    const turn = isObject(turnFields) ? turnFields : {};
    let res: Response;
    try {
      res = await to(turnsPath, {
        ...turn,
        // The message names the card pressed: a later card in the chat can
        // reuse its tool-use id.
        parts: [
          { type: "interaction_result", toolUseId: widget.toolUseId, messageId: widgetId, output },
        ],
      });
    } finally {
      answering.delete(widgetId);
    }
    if (!res.ok) return res;
    const turnReply = await res.json().catch(() => ({}));
    return Response.json(
      { ...(isObject(turnReply) ? turnReply : {}), answered: true },
      { status: res.status },
    );
  }

  return app;
}

/** The widget a message holds, or null when it holds no widget. */
function readWidget(chatId: string, content: string | null): StoredWidget | null {
  let parts: unknown;
  try {
    parts = JSON.parse(content ?? "");
  } catch {
    return null;
  }
  if (!Array.isArray(parts) || parts.length !== 1) return null;
  const part = parts[0];
  if (!isObject(part) || typeof part.toolUseId !== "string" || typeof part.appId !== "string") {
    return null;
  }
  const ui =
    part.type === "widget"
      ? part.ui
      : part.type === "pending_interaction" && isObject(part.render)
        ? part.render.ui
        : undefined;
  if (!isObject(ui) || !Array.isArray(ui.components)) return null;
  return {
    chatId,
    toolUseId: part.toolUseId,
    appId: part.appId,
    componentId:
      isObject(part.render) && typeof part.render.componentId === "string"
        ? part.render.componentId
        : undefined,
    props: isObject(part.render) && isObject(part.render.props) ? part.render.props : {},
    components: ui.components,
    waits: part.type === "pending_interaction",
  };
}

/** Every event a component on the widget declares. */
function eventNames(components: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const component of components) {
    if (!isObject(component)) continue;
    const event = isObject(component.action) ? component.action.event : undefined;
    if (isObject(event) && typeof event.name === "string") names.add(event.name);
  }
  return names;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
