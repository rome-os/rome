// A visitor chat: the one chat a visitor of a shared app has about it
// (docs/domains/chats.md#visitor-chat). Its routes are the only way a visitor
// reaches a chat. Each request is admitted here, and the chat it reaches is
// the one Rome derives from the visitor and the app, never one the request
// names. Access contract: docs/design/access.md.

import { createHash } from "node:crypto";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { decide, GUARDIAN_ONLY } from "../../access/permissions.js";
import { mayEnter } from "../../access/entry.js";
import { currentSessionActor, sessionOwnerKey } from "../../access/session-actor.js";
import {
  appPermissions,
  loadAppPermissionsSetting,
  visitorChatOpen,
} from "../../apps/app-permissions.js";
import { isResolvedApp } from "../../apps/state.js";
import { decodeAppIdPathSegment, InvalidAppApiPathError } from "../helpers.js";
import { createLogger } from "../../logger.js";
import type { ApiDeps } from "../deps.js";

const log = createLogger("visitor-chat");

/** The id of `owner`'s visitor chat with app `appId`: one per visitor and app. */
export function visitorChatIdOf(owner: string, appId: string): string {
  return `app-visitor-${createHash("sha256").update(`${owner}\n${appId}`).digest("hex").slice(0, 24)}`;
}

/** Who a request is admitted as, and the chat it reaches; or why it is refused. */
export type VisitorAdmission =
  | { ok: true; owner: string; chatId: string; appId: string; appName: string }
  | { ok: false; status: ContentfulStatusCode; error: string };

/**
 * Admits a request to app `appId`'s visitor chat. It asks four things, each
 * time: someone is signed in who is not on the team, the app is shared with
 * them, the app's chat is on, and the app is installed. The guardian and the
 * members chat with the app in the dashboard, in their app main chat.
 */
export async function admitVisitor(
  deps: Pick<ApiDeps, "db" | "dashboardAccessState" | "appCatalog">,
  appId: string,
): Promise<VisitorAdmission> {
  const actor = await currentSessionActor();
  if (actor?.kind !== "visitor") {
    return actor?.kind === "guardian"
      ? { ok: false, status: 403, error: "The guardian chats with the app in the dashboard" }
      : { ok: false, status: 401, error: "Visitor authentication required" };
  }
  if (await mayEnter(actor, deps.dashboardAccessState)) {
    return { ok: false, status: 403, error: "A member chats with the app in the dashboard" };
  }
  const setting = await loadAppPermissionsSetting(deps.db);
  const permission = appPermissions(setting).get(appId) ?? GUARDIAN_ONLY;
  if (decide(permission, { kind: "visitor", email: actor.email }) !== "allowed") {
    return { ok: false, status: 403, error: "Forbidden" };
  }
  if (!visitorChatOpen(setting, appId)) {
    return { ok: false, status: 403, error: "Chat is off for this app" };
  }
  const app = deps.appCatalog.get(appId);
  if (!isResolvedApp(app) || app.state !== "installed" || !app.enabled) {
    return { ok: false, status: 404, error: `App "${appId}" is not installed` };
  }
  const owner = sessionOwnerKey(actor);
  return {
    ok: true,
    owner,
    chatId: visitorChatIdOf(owner, appId),
    appId,
    appName: app.displayName,
  };
}

/** A route answer: a JSON body and its status. */
export interface VisitorRouteAnswer {
  status: ContentfulStatusCode;
  body: unknown;
}

/** What the visitor routes ask of the dashboard chat runtime. */
export interface VisitorChatRuntime {
  /** Makes the chat on its first open; finds it after. */
  ensureChat(admitted: Extract<VisitorAdmission, { ok: true }>): Promise<void>;
  /** The chat's messages, the visitor's and the agent's replies, without the work behind them. */
  messages(chatId: string): Promise<unknown[]>;
  /** The chat's turns that have not ended. */
  turns(chatId: string): unknown[];
  /** The chat's live events a visitor follows: its messages as they are said, typing, reactions. */
  events(c: Context, chatId: string): Response | Promise<Response>;
  /** Sends the visitor's text into the chat, as the composer sends it. */
  send(
    chatId: string,
    body: { text?: string; parts?: unknown[]; inputId?: string; workspace?: unknown },
  ): Promise<VisitorRouteAnswer>;
  /** Whether turn `turnId` runs in chat `chatId`. */
  turnIn(chatId: string, turnId: string): Promise<boolean>;
  /** The turn's stream, with the agent's reply text only. */
  stream(c: Context, turnId: string): Response | Promise<Response>;
  /** Stops the turn. */
  stop(turnId: string): Promise<VisitorRouteAnswer>;
}

/** The one `interaction_result` part an answer to a card is, or null for anything else. */
function cardAnswerOf(parts: unknown): Record<string, unknown> | null {
  if (!Array.isArray(parts) || parts.length !== 1) return null;
  const [part] = parts as unknown[];
  if (!part || typeof part !== "object") return null;
  const { type, toolUseId, messageId, output } = part as Record<string, unknown>;
  if (type !== "interaction_result" || typeof toolUseId !== "string") return null;
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  // The card pressed, which a widget's answer names.
  return { type, toolUseId, ...(typeof messageId === "string" ? { messageId } : {}), output };
}

function appIdOf(segment: string): string | null {
  try {
    return decodeAppIdPathSegment(segment);
  } catch (err) {
    if (err instanceof InvalidAppApiPathError) return null;
    throw err;
  }
}

/**
 * {@link admitVisitor} to the app a path segment names. An id no app can have
 * is an app shared with no one: whoever asks is refused as for any app not
 * shared with them, never told the id is bad.
 */
export function admitVisitorAt(
  deps: Pick<ApiDeps, "db" | "dashboardAccessState" | "appCatalog">,
  segment: string,
): Promise<VisitorAdmission> {
  return admitVisitor(deps, appIdOf(segment) ?? "");
}

/**
 * `/visitor-chat/:appId/...`: open the chat, read its messages and running
 * turns, follow its live events, send text or a card's answer, follow a
 * reply, and stop it. Every other chat route stays closed to a visitor.
 */
export function visitorChatRoutes(
  deps: Pick<ApiDeps, "db" | "dashboardAccessState" | "appCatalog">,
  runtime: VisitorChatRuntime,
) {
  const app = new Hono<{ Variables: { visitorChat: Extract<VisitorAdmission, { ok: true }> } }>();

  app.use("/visitor-chat/:appId/*", async (c, next) => {
    const admitted = await admitVisitorAt(deps, c.req.param("appId") ?? "");
    if (!admitted.ok) return c.json({ error: admitted.error }, admitted.status);
    c.set("visitorChat", admitted);
    await next();
  });

  app.post("/visitor-chat/:appId/open", async (c) => {
    const admitted = c.get("visitorChat");
    await runtime.ensureChat(admitted);
    return c.json({ chatId: admitted.chatId, appId: admitted.appId, name: admitted.appName });
  });

  app.get("/visitor-chat/:appId/messages", async (c) => {
    const { chatId } = c.get("visitorChat");
    return c.json({ messages: await runtime.messages(chatId), turns: runtime.turns(chatId) });
  });

  app.get("/visitor-chat/:appId/events", async (c) => {
    const admitted = c.get("visitorChat");
    await runtime.ensureChat(admitted);
    return runtime.events(c, admitted.chatId);
  });

  app.post("/visitor-chat/:appId/turns", async (c) => {
    const admitted = c.get("visitorChat");
    const body = (await c.req.json().catch(() => null)) as {
      text?: unknown;
      parts?: unknown;
      inputId?: unknown;
      workspace?: unknown;
    } | null;
    // Text, or the answer to one of the chat's cards: no files, skills,
    // replies or model picks.
    const text = typeof body?.text === "string" ? body.text : "";
    const answer = cardAnswerOf(body?.parts);
    if (!text.trim() && !answer)
      return c.json({ error: "text or a card's answer is required" }, 400);
    await runtime.ensureChat(admitted);
    const sent = await runtime.send(admitted.chatId, {
      ...(answer ? { parts: [answer] } : { text }),
      ...(typeof body?.inputId === "string" ? { inputId: body.inputId } : {}),
      ...(body?.workspace !== undefined ? { workspace: body.workspace } : {}),
    });
    if (sent.status >= 500) log.warn("visitor message failed", { appId: admitted.appId });
    return c.json(sent.body, sent.status);
  });

  app.get("/visitor-chat/:appId/turns/:turnId/stream", async (c) => {
    const { chatId } = c.get("visitorChat");
    const turnId = c.req.param("turnId");
    if (!(await runtime.turnIn(chatId, turnId))) return c.json({ error: "Not found" }, 404);
    return runtime.stream(c, turnId);
  });

  app.post("/visitor-chat/:appId/turns/:turnId/interrupt", async (c) => {
    const { chatId } = c.get("visitorChat");
    const turnId = c.req.param("turnId");
    if (!(await runtime.turnIn(chatId, turnId))) return c.json({ error: "Not found" }, 404);
    const stopped = await runtime.stop(turnId);
    return c.json(stopped.body, stopped.status);
  });

  return app;
}
