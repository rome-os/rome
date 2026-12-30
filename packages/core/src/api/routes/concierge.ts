import {
  type ConciergeChatsResponse,
  type ConciergeChatWorkResponse,
  type ConciergeChatStartRequest,
  type ConciergeConnectorsResponse,
  type ConciergePinMoveRequest,
  type ConciergeChatSettings,
} from "@rome/api-types/concierge";
import {
  CONCIERGE_UNREAD_CAP,
  ChatSettingsError,
  fixedName,
  unreadOfChats,
} from "../../concierge/service.js";
import type { OwnerProfile } from "../../concierge/owners.js";
import type { Context } from "hono";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { enteredOwnerKey, enteredPerson } from "../../access/require-entry.js";
import { bySignedInSession } from "../../access/team.js";
import { orderTopicChats } from "@rome/api-types/topic-chat-order";
import { timestampToMillis } from "../../lib/timestamp.js";
import { timestampToIso } from "../helpers.js";
import type { ApiDeps } from "../deps.js";
import { appHasPage } from "./apps.js";

const CHATS_STATUSES = ["active", "archived", "all"] as const;

function isChatsStatus(value: string): value is (typeof CHATS_STATUSES)[number] {
  return (CHATS_STATUSES as readonly string[]).includes(value);
}

/** The move a move-pin body asks for, or null when it asks for none. */
function pinMoveOf(body: unknown): ConciergePinMoveRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const { direction, after } = body as Record<string, unknown>;
  if (direction === "up" || direction === "down") return { direction };
  if (after === null || typeof after === "string") return { after };
  return null;
}

export { CONCIERGE_UNREAD_CAP };

/** An SSE stream of what `subscribe` emits, with a heartbeat, until the client goes. */
export function streamEvents(
  c: Context,
  subscribe: (emit: (event: string, data: unknown) => void) => () => void,
): Response {
  return streamSSE(c, async (sse) => {
    let close!: () => void;
    let finished = false;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    let unsubscribe = () => {};
    const heartbeat = setInterval(() => {
      sse.writeSSE({ event: "keepalive", data: "" }).catch(finish);
    }, 20_000);
    function finish() {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      unsubscribe();
      close();
    }
    unsubscribe = subscribe((event, data) => {
      sse.writeSSE({ event, data: JSON.stringify(data) }).catch(finish);
    });
    sse.onAbort(finish);
    await closed;
  });
}

export function conciergeRoutes(
  deps: Pick<ApiDeps, "concierge" | "webchatRepo"> &
    Partial<Pick<ApiDeps, "appCatalog" | "connectionIntros">>,
): Hono {
  const app = new Hono();

  // The caller's main Concierge chat, created on first use, and how many
  // agent messages it got since it was last read. 404 without the Concierge service.
  app.get("/concierge/session", async (c) => {
    const owner = enteredOwnerKey(c);
    const concierge = deps.concierge;
    if (!concierge) {
      return c.json({ error: "Concierge is not available" }, 404);
    }
    const id = await concierge.ensureChatId(owner);
    const unread = await deps.webchatRepo.countUnreadAgentMessages(id, CONCIERGE_UNREAD_CAP);
    return c.json({ id, unread });
  });

  // The caller's Concierge chats: the main chat, created on first use, then
  // the topic chats in list order, each with its unread count, 0 for a chat
  // on a connection, and whether it is in Older or, a chat on a connection, in Channels. `status=archived` lists only archived topic chats and `all`
  // lists them after the rest. `includeChannelChats=1` lists the chats on
  // connections among the topic chats; a client that cannot open one asks
  // without it. 404 without the Concierge service.
  app.get("/concierge/chats", async (c) => {
    const owner = enteredOwnerKey(c);
    const concierge = deps.concierge;
    if (!concierge) {
      return c.json({ error: "Concierge is not available" }, 404);
    }
    const status = c.req.query("status") ?? "active";
    if (!isChatsStatus(status)) {
      return c.json({ error: "status is active, archived or all" }, 400);
    }
    const scope = c.req.query("scope") ?? "mine";
    if (scope !== "mine" && scope !== "all") {
      return c.json({ error: "scope is mine or all" }, 400);
    }
    const allTopics = scope === "all";
    const connections = c.req.query("includeChannelChats") === "1";
    const rows = await concierge.listChatRows(owner, allTopics, connections);
    // Counted once: the rows' counts and the total the app icons show. A chat
    // on a connection is read on its platform, so Rome counts nothing unread
    // in it: its row says 0 and it adds nothing to the total
    // (docs/domains/chats.md#chat-on-a-connection).
    const ownRows = rows.filter(
      (row) => (!row.ownerKey || row.ownerKey === owner) && !row.connection,
    );
    const { unread, total: unreadTotal } = await unreadOfChats(ownRows, deps.webchatRepo);
    const active = rows.map((row) => ({
      ...row,
      unread: unread.get(row.id) ?? 0,
      older: false,
      channels: false,
      pinnedAt: row.ownerKey && row.ownerKey !== owner ? null : row.pinnedAt,
    }));
    // Archived topic chats come after the others, as the service orders
    // them, and none is in Older.
    const archived =
      status === "active"
        ? []
        : (await concierge.listArchivedTopicChatRows(owner, allTopics)).map((row) => ({
            ...row,
            unread: 0,
            older: false,
            channels: false,
            archived: true as const,
          }));
    const listed = [
      ...(status === "archived"
        ? []
        : [
            ...active.filter((chat) => chat.main),
            ...orderTopicChats(
              active.filter((chat) => !chat.main),
              (chat) => ({
                activityAt: timestampToMillis(chat.activityAt),
                pinnedAt: chat.pinnedAt ? chat.pinnedAt.getTime() : null,
                unread: chat.unread,
                onConnection: Boolean(chat.connection),
              }),
              Date.now(),
            ),
          ]),
      ...archived,
    ];
    const ownerProfiles = new Map<string, Promise<OwnerProfile>>();
    const otherOwner = async (key: string) => {
      let read = ownerProfiles.get(key);
      if (!read) {
        read = concierge.owners.profileOf(key);
        ownerProfiles.set(key, read);
      }
      const profile = await read;
      return {
        owner: labelOf(profile, key),
        ...(profile.avatarUrl ? { ownerAvatarUrl: profile.avatarUrl } : {}),
      };
    };
    const chats = await Promise.all(
      listed.map(async (chat) => {
        const activity = await concierge.activity?.current(chat.id);
        return {
          id: chat.id,
          name: chat.name,
          ...(chat.ownerKey && chat.ownerKey !== owner ? await otherOwner(chat.ownerKey) : {}),
          main: chat.main,
          ...(chat.appId ? { appId: chat.appId } : {}),
          ...(chat.appMain ? { appMain: true as const } : {}),
          unread: chat.unread,
          ...(activity ? { activity } : {}),
          activityAt: timestampToIso(chat.activityAt),
          pinnedAt: chat.pinnedAt ? timestampToIso(chat.pinnedAt) : null,
          ...("archived" in chat ? { archived: true as const } : {}),
          ...(chat.older ? { older: true as const } : {}),
          ...(chat.channels ? { channels: true as const } : {}),
          ...(chat.connection ? { connection: chat.connection } : {}),
        };
      }),
    );
    return c.json({ chats, unreadTotal } satisfies ConciergeChatsResponse);
  });

  // What archiving or deleting a topic chat moves to its owner's main chat: its follows and open tasks, and, while it is archived, the
  // follows its archive moved. An archived topic chat answers too, for its
  // unarchive. 404 for the main chat and without the Concierge service.
  app.get("/concierge/chats/:chatId/follows-and-tasks", async (c) => {
    const concierge = deps.concierge;
    if (!concierge) return c.json({ error: "Concierge is not available" }, 404);
    const chatId = c.req.param("chatId");
    const owner = await concierge.ownerOfTopicChat(chatId);
    if (owner === null) {
      return c.json({ error: "No such topic chat" }, 404);
    }
    const { follows, openTasks, movedFollows } = await concierge.followsAndTasksOf(chatId, owner);
    return c.json({
      follows,
      openTasks: openTasks.map(({ id, title }) => ({ id, title })),
      movedFollows,
    } satisfies ConciergeChatWorkResponse);
  });

  // Starts a topic chat for the caller that follows the default provider, with
  // the working folders it names, an app chat when the body names an app. With
  // `main: true` and an app it opens the caller's app main chat instead: 200
  // with the one they have, unarchived if it was archived, 201 with a new one. 404 without the Concierge
  // service; 400 with the reason for a folder that fails its check or an app
  // it cannot open beside the chat.
  app.post("/concierge/chats", async (c) => {
    const owner = enteredOwnerKey(c);
    const concierge = deps.concierge;
    if (!concierge) {
      return c.json({ error: "Concierge is not available" }, 404);
    }
    const body = await c.req
      .json<Partial<ConciergeChatStartRequest>>()
      .catch(() => ({}) as Partial<ConciergeChatStartRequest>);
    // No name starts an untitled chat, which its first message names.
    if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) {
      return c.json({ error: "name must not be empty" }, 400);
    }
    if (body.main === true && body.appId === undefined) {
      return c.json({ error: "main needs an appId" }, 400);
    }
    // An app chat is with an app the dashboard can open beside it.
    if (body.appId !== undefined) {
      const appId = body.appId;
      if (typeof appId !== "string" || !deps.appCatalog || !appHasPage(deps.appCatalog, appId)) {
        return c.json({ error: "appId must name an installed app with a page" }, 400);
      }
      if (body.main === true) {
        const name = deps.appCatalog?.get(appId)?.displayName ?? appId;
        const { chat, created } = await concierge.openAppMainChat(owner, appId, name);
        const unread = created
          ? 0
          : await deps.webchatRepo.countUnreadAgentMessages(chat.id, CONCIERGE_UNREAD_CAP);
        return c.json({ ...chat, unread }, created ? 201 : 200);
      }
    }
    // Working folders a new chat's blank page picked: each is checked as its
    // Settings dialog checks it, and a refused one starts no chat.
    try {
      const chat = await concierge.startTopicChat(
        owner,
        body.name,
        body.workingFolders,
        body.appId,
      );
      return c.json({ ...chat, unread: 0 }, 201);
    } catch (error) {
      if (!(error instanceof ChatSettingsError)) throw error;
      return c.json({ error: error.message, code: error.code }, 400);
    }
  });

  // Moves one of the caller's pinned chats among them (ConciergePinMoveRequest).
  // 404 without the Concierge service, or when a chat named is no pinned chat
  // of theirs.
  app.post("/concierge/chats/:chatId/move-pin", async (c) => {
    const concierge = deps.concierge;
    if (!concierge) return c.json({ error: "Concierge is not available" }, 404);
    const move = pinMoveOf(await c.req.json<unknown>().catch(() => null));
    if (!move) {
      return c.json({ error: "Give direction, up or down, or after, a chat id or null" }, 400);
    }
    const moved = await concierge.movePinnedChat(c.req.param("chatId"), enteredOwnerKey(c), move);
    return moved ? c.body(null, 204) : c.json({ error: "No such pinned chat" }, 404);
  });

  // Another owner's name, as All chats labels their chats and Settings name
  // whose chat it is.
  const labelOf = (profile: OwnerProfile, key: string) => profile.name || profile.email || key;
  const ownerLabel = async (concierge: NonNullable<ApiDeps["concierge"]>, key: string) =>
    labelOf(await concierge.owners.profileOf(key), key);

  // Who edits a chat's Settings, every one of them alike: everyone on the
  // team who opens the chat, the guardian and every member, whoever owns it,
  // from their own signed-in session; never Rome's loopback work, such as an
  // agent's shell (docs/domains/chats.md#chat-settings).
  const mayEdit = (c: Context) => bySignedInSession(enteredPerson(c));

  // What app builds from before chat memory files read: the file as the notes,
  // which `canChangeInstructions` tells them to show only, and no decisions.
  // Those builds refuse every save while the notes are over 2,000 characters.
  const forOlderApps = (memory: string) => {
    const chars = Array.from(memory);
    return {
      notes: chars.length > 2_000 ? `${chars.slice(0, 1_999).join("")}…` : memory,
      decisions: [],
      canChangeInstructions: false,
    };
  };

  // A Concierge chat's settings, the main chat's, a topic chat's or a chat on
  // a connection's: its name and working folders, and its memory to read
  // (docs/domains/chats.md#chat-memory), with its owner's name when it is not
  // the caller's. 404 without the Concierge service.
  app.get("/concierge/chats/:chatId/settings", async (c) => {
    const concierge = deps.concierge;
    if (!concierge) return c.json({ error: "Concierge is not available" }, 404);
    const chatId = c.req.param("chatId");
    const owner = await concierge.ownerOfConciergeChat(chatId);
    const settings = owner === null ? null : await concierge.chatSettings(chatId, owner);
    if (owner === null || !settings) return c.json({ error: "No such Concierge chat" }, 404);
    return c.json({
      name: settings.name,
      workingFolders: settings.workingFolders,
      memory: settings.memory,
      canEdit: mayEdit(c),
      ...(owner !== enteredOwnerKey(c) ? { owner: await ownerLabel(concierge, owner) } : {}),
      ...(fixedName(settings) ? { fixedName: true as const } : {}),
      ...forOlderApps(settings.memory.content),
    } satisfies ConciergeChatSettings);
  });

  // Changes a Concierge chat's settings, as the Concierge's topic_update does:
  // fields left out stay, and workingFolders replaces the whole list. 403
  // (code "forbidden") for Rome's loopback work; 409 while it is archived, or
  // when expectedWorkingFolders is no longer what is stored (code
  // "conflict"); 400 with the reason for a value that fails its check, a new
  // name for the main chat included, and for the chat's memory, which only
  // its file changes.
  app.patch("/concierge/chats/:chatId/settings", async (c) => {
    const concierge = deps.concierge;
    if (!concierge) return c.json({ error: "Concierge is not available" }, 404);
    const body = await c.req.json<unknown>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Expected a JSON object" }, 400);
    }
    const update = body as Record<string, unknown>;
    const chatId = c.req.param("chatId");
    const owner = await concierge.ownerOfConciergeChat(chatId);
    if (owner === null) return c.json({ error: "No such Concierge chat" }, 404);
    if (!mayEdit(c)) {
      return c.json(
        { error: "Settings change only from a person's own session", code: "forbidden" },
        403,
      );
    }
    // Sent by an app build from before chat memory files: saying so keeps the
    // person's words on their screen, rather than dropping them.
    if (update.notes !== undefined || update.removeDecisions !== undefined) {
      return c.json(
        {
          error:
            "Nothing was saved: instructions can't be changed here any more. Ask Rome in the chat to change them, or edit the chat's file on the Memory page.",
          code: "memory_file",
        },
        400,
      );
    }
    try {
      const settings = await concierge.updateChatSettings(chatId, owner, {
        name: update.name,
        workingFolders: update.workingFolders,
        expectedWorkingFolders: update.expectedWorkingFolders,
      });
      return c.json({
        ...settings,
        canEdit: true,
        ...(owner !== enteredOwnerKey(c) ? { owner: await ownerLabel(concierge, owner) } : {}),
        ...forOlderApps(settings.memory.content),
      } satisfies ConciergeChatSettings);
    } catch (error) {
      if (!(error instanceof ChatSettingsError)) throw error;
      const status = error.code === "not_found" ? 404 : error.code === "invalid" ? 400 : 409;
      return c.json({ error: error.message, code: error.code }, status);
    }
  });

  // The same `concierge_activity` events as the `concierge.activity` topic
  // of the live events socket, for a tab that cannot open the socket: the
  // caller's chats only.
  app.get("/concierge/activity/events", async (c) => {
    const owner = enteredOwnerKey(c);
    const activity = deps.concierge?.activity;
    if (!activity) {
      return c.json({ error: "Concierge is not available" }, 404);
    }
    return streamEvents(c, (emit) => activity.subscribe(owner, emit));
  });

  // The Concierge's connectors: every tool it can act through or watch, with
  // what it follows there, and the rules. The same structure its following
  // list returns, read by native clients. The caller's follows and rules;
  // 404 without the Concierge service.
  const followingOf = async (c: Context) => {
    const owner = enteredOwnerKey(c);
    const concierge = deps.concierge;
    if (!concierge) {
      return { error: c.json({ error: "Concierge is not available" }, 404) };
    }
    return { concierge, following: concierge.following, owner };
  };
  const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

  app.get("/concierge/connectors", async (c) => {
    const { following, owner, error } = await followingOf(c);
    if (error) return error;
    try {
      return c.json((await following.list(owner)) satisfies ConciergeConnectorsResponse);
    } catch (err) {
      return c.json({ error: messageOf(err) }, 502);
    }
  });

  // A member connected a service from a connect card in a Concierge chat: the
  // Concierge hears of it there, quietly, and goes on. The service must be
  // connected as the list reads it now, so a call cannot make the Concierge
  // believe something that is not so. A connect the card started on Rome's
  // own start link names the chat, and Rome tells it itself
  // (concierge/connection-intros.ts); the card calls this only for one Rome cannot
  // tie to the chat: a Composio service, one finished in Settings, or one
  // that was connected already.
  app.post("/concierge/chats/:chatId/service-connected", async (c) => {
    const { concierge, following, error } = await followingOf(c);
    if (error) return error;
    const chatId = c.req.param("chatId");
    const owner = await concierge.ownerOfLiveChat(chatId);
    if (owner === null) {
      return c.json({ error: "No such Concierge chat" }, 404);
    }
    const body = await c.req
      .json<{ service?: unknown }>()
      .catch(() => ({}) as { service?: unknown });
    const service = typeof body.service === "string" ? body.service : "";
    // Read before the list, which can take as long as Rome's own look at GitHub.
    const romeTells = deps.connectionIntros?.tells(chatId, service) ?? false;
    try {
      const { connectors } = await following.list(owner);
      if (!connectors.some((entry) => entry.service === service && entry.state === "working")) {
        return c.json({ error: "That service is not connected" }, 409);
      }
    } catch (err) {
      return c.json({ error: messageOf(err) }, 502);
    }
    if (!romeTells && !deps.connectionIntros?.tells(chatId, service)) {
      concierge.serviceConnected(chatId, service);
    }
    return c.body(null, 202);
  });

  // The caller's browser time zone, which a visitor's digest times and quiet
  // hours are read in. The guardian's comes from their own setting, so theirs
  // changes nothing here.
  app.put("/concierge/timezone", async (c) => {
    const { following, owner, error } = await followingOf(c);
    if (error) return error;
    const body = await c.req
      .json<{ timeZone?: unknown }>()
      .catch(() => ({}) as { timeZone?: unknown });
    const timeZone = typeof body.timeZone === "string" ? body.timeZone.trim() : "";
    if (!isTimeZone(timeZone)) return c.json({ error: "timeZone must be an IANA time zone" }, 400);
    await following.setTimezone(owner, timeZone);
    return c.body(null, 204);
  });

  return app;
}

function isTimeZone(value: string): boolean {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
