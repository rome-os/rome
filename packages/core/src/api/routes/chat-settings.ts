import { Hono } from "hono";
import type {
  ChatRef,
  ChatSettingField,
  PartialChatSettings,
  SettingsActor,
} from "@rome-os/app-runtime";
import { currentSessionActor } from "../../access/session-actor.js";
import { settingsActorOf } from "../../chat-settings/settings-actor.js";
import type { ApiDeps } from "../deps.js";

/** Who a dashboard change to a chat's settings is recorded as written by: a
 *  member or a community account as a member, never the guardian, and the
 *  guardian for the guardian or an in-process caller that crossed no border.
 *  Whoever no session names writes nothing. */
async function dashboardActor(): Promise<SettingsActor> {
  const actor = await currentSessionActor();
  if (!actor) return settingsActorOf({ kind: "guardian" }, "dashboard");
  if (actor.kind === "anonymous") throw new Error("Not signed in");
  return settingsActorOf(actor, "dashboard");
}

function parseRef(value: unknown): ChatRef {
  if (!value || typeof value !== "object") throw new Error("ref is required");
  const ref = value as { connectionId?: unknown; chatId?: unknown };
  if (typeof ref.connectionId !== "string" || !ref.connectionId) {
    throw new Error("ref.connectionId is required");
  }
  if (typeof ref.chatId !== "string") {
    throw new Error("ref.chatId is required");
  }
  return ref as ChatRef;
}

// `/conversation-settings` is the path a dashboard from before the chat rename
// calls, so both answer until that dashboard is gone.
const PATHS = ["/chat-settings", "/conversation-settings"];

export function chatSettingsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();
  for (const path of PATHS) mount(app, path, deps);
  return app;
}

function mount(app: Hono, path: string, deps: ApiDeps) {
  app.get(path, async (c) => {
    const limit = Number.parseInt(c.req.query("limit") ?? "50", 10);
    const page = await deps.chatSettings.list({
      connectionId: c.req.query("connectionId"),
      query: c.req.query("query"),
      cursor: c.req.query("cursor"),
      changed: c.req.query("changed") === "true",
      limit: Number.isFinite(limit) ? limit : 50,
      availability: c.req.query("availability") as
        | "online"
        | "offline"
        | "not-connected"
        | undefined,
    });
    return c.json(page);
  });

  app.patch(path, async (c) => {
    try {
      const body = await c.req.json<{
        ref?: unknown;
        set?: PartialChatSettings;
        clear?: ChatSettingField[];
      }>();
      return c.json(
        await deps.chatSettings.update({
          ref: parseRef(body.ref),
          set: body.set ?? {},
          clear: Array.isArray(body.clear) ? body.clear : [],
          actor: await dashboardActor(),
        }),
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post(`${path}/reset`, async (c) => {
    try {
      const body = await c.req.json<{ ref?: unknown }>();
      return c.json(
        await deps.chatSettings.reset({
          ref: parseRef(body.ref),
          actor: await dashboardActor(),
        }),
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
