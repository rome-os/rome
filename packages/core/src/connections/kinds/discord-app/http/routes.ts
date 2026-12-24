// The dashboard's routes for Rome's own Discord bot: the servers bound to this
// Rome, the link that adds the bot to another server, and removing a server;
// and for Settings → Team, each person's own Discord account. Each asks the
// Discord gateway Worker live.

import { Hono } from "hono";
import { isSameOriginMutationRequest } from "../../../../lib/mutation-origin.js";
import { isDiscordAppRefusal } from "../errors.js";
import { runDiscordApp } from "../run.js";
import type { DiscordAppCloud } from "../worker.js";

/** A Discord account someone connected, with the name and avatar it showed. */
export interface DiscordAccountSeen {
  userId: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface DiscordAppRoutesDeps {
  cloud: DiscordAppCloud;
  /** The name of the person a Discord account belongs to. */
  nameOf: (userId: string) => Promise<string | undefined>;
  /** The Rome Cloud account of the person this request runs for, when they
   *  have one. Rome Cloud lets only that account finish adding the bot. */
  requester: () => Promise<string | undefined>;
  /** Whether Rome's Discord bot is connected on this Rome. */
  isOn: () => boolean;
  /** Whether someone trusts the installation. Trust lives outside
   *  Connections, so this comes in. */
  isTrusted: (installationId: string) => Promise<boolean>;
  /** Told once Rome is removed from a server here, and never when the server
   *  itself removes Rome. */
  serverRemoved: (serverId: string) => Promise<void>;
  /** The id of the person this request runs for, when their own signed-in
   *  browser made it; null otherwise. */
  person: () => Promise<string | null>;
  /** The Discord accounts people connected. Whose an account is lives
   *  outside Connections, so these come in. */
  accounts: {
    of(personId: string): Promise<DiscordAccountSeen | null>;
    /** The Discord account of each member who connected one, by email. */
    teamNames(): Promise<Record<string, DiscordAccountSeen>>;
    /** The guardian's Discord account. */
    guardian(): Promise<DiscordAccountSeen | null>;
    unlinked(personId: string, userId: string): Promise<void>;
  };
}

function refusal(error: unknown) {
  if (isDiscordAppRefusal(error)) {
    return { body: { error: error.message, code: error.code }, status: 502 as const };
  }
  return {
    body: { error: error instanceof Error ? error.message : String(error), code: "failed" },
    status: 502 as const,
  };
}

export function discordAppRoutes(deps: DiscordAppRoutesDeps): Hono {
  const app = new Hono();
  const base = "/connections/discord-app";

  app.get(`${base}/servers`, async (c) => {
    let shown;
    try {
      const [{ servers, users }, live] = await Promise.all([
        runDiscordApp(deps.cloud.bindings()),
        // Names and icons as Discord shows them now; without them the list
        // still shows, with the names the Worker stored.
        runDiscordApp(deps.cloud.servers()).catch(() => []),
      ]);
      const looks = new Map(live.map((server) => [server.id, server]));
      // The name of the person a Discord account belongs to; the Worker keeps only ids.
      const named = await Promise.all(
        users.map(async (user) => {
          const name = await deps.nameOf(user.userId).catch(() => undefined);
          return { ...user, ...(name ? { name } : {}) };
        }),
      );
      shown = {
        servers: servers.map(({ installationId, ...server }) => {
          const look = looks.get(server.serverId);
          return {
            ...server,
            serverName: look?.name || server.serverName,
            serverIcon: look?.icon ?? null,
            installationId: installationId ?? null,
          };
        }),
        users: named,
      };
    } catch (error) {
      const { body, status } = refusal(error);
      return c.json(body, status);
    }
    // Read outside the try, so a fault of Rome's own database is not blamed on
    // Discord or Rome Cloud. A server whose installation Rome Cloud did not
    // name is trusted by nobody.
    const listed = await Promise.all(
      shown.servers.map(async (server) => ({
        ...server,
        trusted: server.installationId ? await deps.isTrusted(server.installationId) : false,
      })),
    );
    return c.json({ servers: listed, users: shown.users });
  });

  app.post(`${base}/install-link`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    try {
      return c.json({ url: await runDiscordApp(deps.cloud.installUrl(await deps.requester())) });
    } catch (error) {
      const { body, status } = refusal(error);
      return c.json(body, status);
    }
  });

  // The signed-in person's own Discord account, whether their direct messages
  // to the bot come here, and the Discord accounts of the guardian and the
  // members, which no one but each person can change.
  app.get(`${base}/team`, async (c) => {
    const personId = await deps.person();
    const [you, members, guardian] = await Promise.all([
      personId ? deps.accounts.of(personId) : null,
      deps.accounts.teamNames(),
      deps.accounts.guardian(),
    ]);
    let directHere: boolean | null = null;
    if (you && deps.isOn()) {
      directHere = await runDiscordApp(deps.cloud.bindings())
        .then(({ users }) => users.some((user) => user.userId === you.userId))
        .catch(() => null);
    }
    return c.json({ on: deps.isOn(), you, directHere, guardian, members });
  });

  // The link with which the signed-in person connects their own Discord
  // account. Connecting again moves their direct messages to this Rome.
  app.post(`${base}/account-link`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await deps.person();
    if (!personId) return c.json({ error: "Ask from your own signed-in browser." }, 403);
    try {
      const byAccountId = await deps.requester();
      return c.json({
        url: await runDiscordApp(
          deps.cloud.accountLinkUrl({ personId, ...(byAccountId ? { byAccountId } : {}) }),
        ),
      });
    } catch (error) {
      const { body, status } = refusal(error);
      return c.json(body, status);
    }
  });

  // Disconnects the signed-in person's Discord account: it belongs to nobody
  // here, and its direct messages stop coming here.
  app.delete(`${base}/account`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await deps.person();
    if (!personId) return c.json({ error: "Ask from your own signed-in browser." }, 403);
    const account = await deps.accounts.of(personId);
    if (!account) return c.json({ removed: false });
    try {
      if (deps.isOn()) await runDiscordApp(deps.cloud.removeUser(account.userId));
    } catch (error) {
      const { body, status } = refusal(error);
      return c.json(body, status);
    }
    await deps.accounts.unlinked(personId, account.userId);
    return c.json({ removed: true });
  });

  app.delete(`${base}/servers/:serverId`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const serverId = c.req.param("serverId");
    if (!/^\d{1,20}$/.test(serverId)) return c.json({ error: "Unknown server." }, 400);
    let removed;
    try {
      removed = await runDiscordApp(deps.cloud.removeServer(serverId));
    } catch (error) {
      const { body, status } = refusal(error);
      return c.json(body, status);
    }
    await deps.serverRemoved(serverId);
    return c.json(removed);
  });

  return app;
}
