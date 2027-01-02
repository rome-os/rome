import { refusal, widgetEventRoutes } from "./routes/widget-events.js";
import { devicesRoutes } from "./routes/devices.js";
import { personalDataRoutes } from "../personal-data/routes.js";
import { deviceConnectionRoutes } from "./routes/device-connections.js";
import type { Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, Hono } from "hono";
import { v7 as uuidv7 } from "uuid";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createLogger } from "../logger.js";
import { renderAppIdentity, renderSocialMeta } from "../lib/social-meta.js";
import { SHARE_ROBOTS } from "../lib/share-robots.js";
import { buildAppIdentity } from "./app-home-screen.js";
import { buildAppSocialCard } from "./app-social-card.js";
import { buildShareSocialCard } from "./share-social-card.js";
import { attachTerminalServer } from "../terminal-server.js";
import { attachLiveEventsServer } from "../live-events-server.js";
import { attachNodeConsoleServer } from "../desktops/node-console-server.js";
import { attachDesktopProxy } from "../desktops/desktop-proxy-server.js";
import { attachAppWebSocket } from "./routes/app-websocket-server.js";
import { attachVoiceInputServer, NO_VOICE_INPUT } from "../voice-input/index.js";
import { voiceCallLine } from "../voice-conversation/call-line.js";
import { attachVoiceConversationServer } from "../voice-conversation/conversation-server.js";
import {
  beginMeeting,
  resumeLive,
  endMeeting,
  type MeetingLine,
  type RunningMeetings,
} from "../voice-conversation/meeting.js";
import { voiceInputRoutes } from "./routes/voice-input.js";
import { voiceConversationRoutes } from "./routes/voice-conversation.js";
import { readSpeakingPick } from "../voice-output/speaking-settings.js";
import { errorHandler } from "./middleware/error-handler.js";
import { computerUseRoutes } from "./routes/computer-use.js";
import { defaultApiCacheControl } from "./middleware/cache-control.js";
import { requireEntry } from "../access/require-entry.js";
import {
  currentChatOwner,
  type SessionActor,
  sessionActorMiddleware,
  sessionOwnerKey,
} from "../access/session-actor.js";
import { privateOwnerOf } from "../webchat/privacy.js";
import { needsNoEntry } from "./ways-in.js";
import { admitVisitorAt } from "./routes/visitor-chat.js";
import { healthRoutes } from "./routes/health.js";
import { aiToolsRoutes } from "./routes/ai-tools.js";
import { modelsRoutes } from "./routes/models.js";
import { actionsRoutes } from "./routes/actions.js";
import { appsRoutes, subscribeCatalogChanges } from "./routes/apps.js";
import { agentsRoutes } from "./routes/agents.js";
import { skillsRoutes } from "./routes/skills.js";
import { discordCliRoutes } from "./routes/discord-cli.js";
import { chatSettingsRoutes } from "./routes/chat-settings.js";
import { spacesRoutes } from "./routes/spaces.js";
import { connectionsRoutes } from "./routes/connections.js";
import { requestRomeCloudAccount, setupStartDeps, setupsRoutes } from "./routes/setups.js";
import { approvalsRoutes } from "./routes/approvals.js";
import { appApiDashboardRoutes, appApiPublicRoutes } from "./routes/app-api.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { send } from "../chats/send.js";
import { ownPlatforms } from "../webchat/send.js";
import { createWebchatRuntime, type WebchatRuntime } from "./routes/webchat.js";
import { conciergeRoutes } from "./routes/concierge.js";
import { chatTaskEvents, chatTaskListRoutes } from "./routes/task-list.js";
import { settingsRoutes } from "./routes/settings.js";
import { appKeysRoutes } from "./routes/app-keys.js";
import { vaultRoutes } from "./routes/vault.js";
import { uptimeRoutes } from "./routes/uptime.js";
import { buildInfoRoutes } from "./routes/build-info.js";
import { linkPreviewRoutes } from "./routes/link-previews.js";
import { remotePictureRoutes } from "./routes/remote-picture.js";
import { diagnosisRoutes } from "./routes/diagnosis.js";
import { feedbackRoutes } from "./routes/feedback.js";
import { systemUpgradeRoutes } from "./routes/system-upgrade.js";
import { assistantsRoutes } from "./routes/assistants.js";
import { webhookInvocationsRoutes } from "./routes/webhook-invocations.js";
import { actionExecutionsRoutes } from "./routes/action-executions.js";
import { terminalRoutes } from "./routes/terminal.js";
import { desktopRoutes } from "./routes/desktop.js";
import { authRoutes } from "./routes/auth.js";
import { onboardRoutes } from "./routes/onboard.js";
import { instanceAdoptRoutes } from "./routes/instance-adopt.js";
import { instanceEnrollRoutes } from "./routes/instance-enroll.js";
import { createCloudLogin } from "./routes/cloud-login.js";
import { visitorAuthRoutes } from "./routes/visitor-auth.js";
import { oauthRoutes } from "./routes/oauth.js";
import { integrationsRoutes } from "./routes/integrations.js";
import { assetsRoutes } from "./routes/assets.js";
import { memoryFilesRoutes } from "./routes/memory-files.js";
import { projectsFilesRoutes } from "./routes/projects-files.js";
import { syncRoutes } from "./routes/sync.js";
import { publicAccessRoutes } from "./routes/public-access.js";
import { dashboardAccessRoutes } from "./routes/dashboard-access.js";
import { teamInvitesRoutes } from "./routes/team-invites.js";
import { trustedInstallationsRoutes } from "./routes/trusted-installations.js";
import { accountCodesRoutes } from "./routes/account-codes.js";
import { desktopProxyRoutes } from "./routes/desktop-proxy.js";
import { appAssetsRoutes } from "./routes/app-assets.js";
import { appHomeScreenRoutes } from "./routes/app-home-screen.js";
import { appOgRoutes } from "./routes/app-og.js";
import { appStoreRoutes } from "./routes/app-store.js";
import { showcasePresetRoutes } from "./routes/showcase-presets.js";
import { shareRoutes } from "./routes/share.js";
import { routinesRoutes } from "./routes/routines.js";
import { favorRoutes } from "./routes/favors.js";
import { sessionsRoutes } from "./routes/sessions.js";
import { SessionQueryRepository } from "../db/repositories/session-query.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { agentOfKindIn } from "../concierge/on-connection.js";
import { accountLinkOf, connectionKindOf } from "../chats/connected-accounts/account-links.js";
import { byChannel, readAccountAgent } from "../chats/connected-accounts/account-agents.js";
import { SessionQueryService } from "../sessions/query-service.js";
import type { ApiConfig, ApiDeps, ApiHandle } from "./deps.js";
import { startConnectionSetup } from "../connections/index.js";

const log = createLogger("api");

export function buildApp(
  deps: ApiDeps,
  config: ApiConfig,
): { app: Hono; webchatRuntime: WebchatRuntime } {
  const app = new Hono();
  app.onError(errorHandler);

  // Same-container Agent surface. This is deliberately outside `/api`, which
  // is Caddy-proxied, and refuses to register on a non-loopback listener.
  app.route(
    "/",
    discordCliRoutes(
      {
        ...deps,
        channelRecords: new ChannelRecordsRepository(
          deps.db,
          accountLinkOf(deps.connectionRegistry),
        ),
      },
      config.host,
    ),
  );

  // Codex's loopback route to Rome credits. Outside `/api` for the same reason.
  app.route("/", deps.romeCreditsProxy);

  // External webhooks — X-API-Key auth, no /api/ prefix. Intentionally outside
  // sessionActorMiddleware: a machine-credential surface records no session
  // actor (the router also enforces this itself via withoutSessionActor).
  app.route("/", webhookRoutes(deps, config.webhookApiKey));

  // Reject ordinary HTTP on the desktop-proxy path before the SPA fallback.
  // WebSocket upgrades are handled by attachDesktopProxy() on the raw server.
  app.route("/", desktopProxyRoutes());

  // Built web assets for installed apps, served at /app-assets/:appId/:version/*.
  app.route("/", appAssetsRoutes(deps));

  // Social card image per installed app, at /app-og/<appId>.png (public).
  app.route("/", appOgRoutes(deps));

  // Home-screen manifest and icon per installed app (public).
  app.route("/", appHomeScreenRoutes(deps));

  // Internal dashboard/app routes — mounted under /api. The entry step below
  // asks who may enter once, so no route here asks again
  // (docs/design/access.md).
  const api = new Hono();

  // Dynamic API responses are mutable single-tenant state; default them to
  // `Cache-Control: no-store` unless a route sets its own policy. Registered
  // first so its post-handler pass runs last and can see the final headers.
  api.use("*", defaultApiCacheControl());

  // Annotate-only (never gates): expose the request's session actor ambiently
  // so any action run during the request is stamped with who triggered it —
  // see access/session-actor.ts and `action_executions.actor`.
  api.use("*", sessionActorMiddleware(deps.db));

  api.use("*", requireEntry(deps.dashboardAccessState, needsNoEntry));

  api.route("/", healthRoutes(deps));
  api.route("/", uptimeRoutes());
  api.route("/", buildInfoRoutes(deps));
  api.route("/", diagnosisRoutes(deps));
  api.route("/", computerUseRoutes(deps));
  for (const kind of deps.connectionKinds) {
    if (kind.routes) api.route("/", kind.routes);
  }
  api.route("/", feedbackRoutes(deps));
  api.route("/", systemUpgradeRoutes(deps));
  api.route("/", authRoutes(deps));
  api.route("/", onboardRoutes(deps));
  api.route("/", instanceEnrollRoutes(deps));
  api.route("/", instanceAdoptRoutes(deps));
  const cloudLogin = createCloudLogin(deps);
  api.route("/", cloudLogin.routes);
  api.route("/", visitorAuthRoutes(deps, { beginVisitorSignIn: cloudLogin.beginVisitorSignIn }));
  api.route("/", oauthRoutes(deps));
  api.route("/", appApiPublicRoutes(deps));
  api.route("/", integrationsRoutes(deps));
  api.route("/", connectionsRoutes(deps));
  api.route("/", setupsRoutes(deps));
  api.route("/", desktopRoutes());
  api.route("/", publicAccessRoutes(deps));
  api.route("/", dashboardAccessRoutes(deps));
  api.route("/", teamInvitesRoutes(deps));
  if (deps.teamGitHubRoutes) api.route("/", deps.teamGitHubRoutes);
  api.route("/", trustedInstallationsRoutes(deps));
  api.route("/", accountCodesRoutes(deps));
  api.route("/", aiToolsRoutes(deps));
  api.route("/", modelsRoutes(deps));
  api.route("/", actionsRoutes(deps));
  api.route("/", appsRoutes(deps));
  api.route("/", agentsRoutes(deps));
  api.route("/", skillsRoutes(deps));
  // Mounted AFTER `appsRoutes` so its static `/apps/:appId/{icon,manifest,...}`
  // handlers win for their reserved sub-paths; everything else falls through
  // to the app's API entrypoint.
  api.route("/", appApiDashboardRoutes(deps));
  api.route("/", appStoreRoutes(deps.appStore));
  api.route("/", showcasePresetRoutes());
  api.route("/", favorRoutes(deps));
  api.route("/", chatSettingsRoutes(deps));
  api.route("/", spacesRoutes(deps));
  api.route("/", approvalsRoutes(deps));
  api.route("/", settingsRoutes(deps));
  api.route("/", voiceInputRoutes(deps));
  api.route("/", voiceConversationRoutes(deps));
  api.route("/", conciergeRoutes(deps));
  api.route("/", chatTaskListRoutes(deps));
  api.route("/", linkPreviewRoutes(deps));
  api.route("/", remotePictureRoutes());
  api.route("/", devicesRoutes(deps));
  api.route("/", personalDataRoutes(deps));
  api.route(
    "/",
    deviceConnectionRoutes({
      ...deps,
      language: async () => (deps.concierge ? deps.concierge.language() : null),
    }),
  );
  api.route("/", appKeysRoutes(deps));
  api.route("/", vaultRoutes(deps));
  api.route("/", routinesRoutes(deps));
  for (const feature of deps.features ?? []) api.route("/", feature.routes);
  api.route("/", assistantsRoutes(deps));
  api.route("/", webhookInvocationsRoutes(deps));
  api.route("/", actionExecutionsRoutes(deps));
  api.route("/", terminalRoutes());
  api.route("/", memoryFilesRoutes());
  api.route("/", assetsRoutes());
  api.route("/", projectsFilesRoutes(deps));
  api.route("/", syncRoutes(deps));
  api.route("/", shareRoutes(deps));
  const sessionChannelRecords = new ChannelRecordsRepository(
    deps.db,
    accountLinkOf(deps.connectionRegistry),
  );
  const sessionAccountAgents = {
    kindOf: connectionKindOf(deps.connectionRegistry),
    agentOfKind: agentOfKindIn(deps.connectionRegistry),
  };
  const sessionQueries = new SessionQueryService({
    repository: new SessionQueryRepository(deps.db, "chats"),
    agentLoader: deps.agentLoader,
    agentsByName: deps.agentsByName,
    appCatalog: deps.appCatalog,
    accountAgentOf: byChannel(sessionChannelRecords, (connectionId) =>
      readAccountAgent(sessionAccountAgents, deps.agentLoader, connectionId),
    ),
    // A channel with no record answers no agent, so the records are every
    // channel that can.
    channelNames: () => sessionChannelRecords.all().map((record) => record.id),
  });
  api.route("/", sessionsRoutes(sessionQueries));

  const { routes: webchatRoutesApp, runtime: webchatRuntime } = createWebchatRuntime(deps);
  api.route("/", webchatRoutesApp);
  // A widget's event goes back through the API, so the turn or the app call
  // it becomes passes every check a direct call would.
  api.route(
    "/",
    widgetEventRoutes({
      webchatRepo: deps.webchatRepo,
      devices: deps.devices,
      forward: (request, env) => app.fetch(request, env),
      admitVisitor: async (appId) => {
        const admitted = await admitVisitorAt(deps, appId);
        return admitted.ok
          ? { chatId: admitted.chatId }
          : refusal({ error: admitted.error }, { status: admitted.status });
      },
      // The setup `POST /connections/:id/grants/:name/setup` starts, so the
      // connect card's Connect is the Connections page's.
      startSetup: async (request) => {
        const startedBy = await requestRomeCloudAccount();
        return startConnectionSetup(setupStartDeps(deps), {
          ...request,
          ...(startedBy ? { startedBy } : {}),
          owner: await currentChatOwner().catch(() => null),
        });
      },
      language: async () => (deps.concierge ? deps.concierge.language() : null),
      ...(deps.commitCreditCard ? { commitCredit: deps.commitCreditCard.card } : {}),
    }),
  );
  // A member back from GitHub answers the chat card that waits on it, through
  // the widget route, as their own press would.
  deps.commitCreditCard?.answerCardsThrough((request, env) => app.fetch(request, env));
  // The backend-turn orchestrator is the single holder of the webchat runtime
  // for all backend session tasks (defer + approvals). It's constructed before
  // buildApp runs, so the runtime is bound after the fact, like the rest of the
  // post-setup wiring.
  deps.backendTurnRunner.setWebchatRuntime(webchatRuntime);
  // Concierge is built before the API layer too. Its sends are Chats' own,
  // with the dashboard taking those into its chats.
  const sendDeps = { ...deps, ownPlatforms: ownPlatforms(webchatRuntime) };
  deps.concierge?.attachDashboard({
    chats: webchatRuntime,
    send: (place, body, as) => send(sendDeps, place, body, as),
  });

  app.route("/api", api);

  // SPA shell. Hono owns it so loopback callers inside the container
  // (`localhost:4141/dashboard`, in-process Chrome CDP, etc.) can reach
  // the dashboard without going through Caddy. External traffic mostly does
  // NOT arrive here: the generated Caddyfile serves the shell + assets
  // straight from disk via `file_server` and proxies only /api, webhooks, app
  // assets, WebSocket upgrades — and the `/apps/*` + `/full/apps/*` document
  // paths, which come here so the social meta can be swapped per app (see
  // lib/caddyfile-generator.ts). Anything else that must reach production
  // browsers has to exist as a file under webRoot (e.g. the boot-written
  // runtime-config.js).
  if (config.webRoot && existsSync(join(config.webRoot, "index.html"))) {
    mountSpa(app, config.webRoot, deps);
  }

  return { app, webchatRuntime };
}

function mountSpa(
  app: Hono,
  webRoot: string,
  deps: Pick<ApiDeps, "appCatalog" | "ogImageStore" | "webchatRepo">,
): void {
  // App document routes get the shell with per-app social meta and
  // home-screen identity. Registered before `serveStatic` so the static
  // handler never answers them, and `no-cache` because Caddy set that on the
  // shell before this path existed — a cached shell points at bundle hashes
  // the next image upgrade removes.
  const appDocument = async (c: Context) => {
    const card = await buildAppSocialCard(deps, c.req.raw);
    const identity = buildAppIdentity(deps, c.req.raw);
    const html = renderAppIdentity(renderSocialMeta(readIndexHtml(webRoot), card), identity);
    return c.html(html, 200, {
      "Cache-Control": "no-cache",
    });
  };
  app.get("/apps/*", appDocument);
  app.get("/full/apps/*", appDocument);

  // A shared chat's page is public but not for search engines. Caddy sets the
  // same header for external traffic.
  app.use("/share/*", async (c, next) => {
    await next();
    c.header("X-Robots-Tag", SHARE_ROBOTS);
  });

  // A shared chat's page gets a card titled by the share. A revoked or unknown
  // token keeps the generic card, so nothing of the share leaks through it.
  app.get("/share/*", async (c) => {
    const card = await buildShareSocialCard(deps, c.req.raw);
    return c.html(renderSocialMeta(readIndexHtml(webRoot), card), 200, {
      "Cache-Control": "no-cache",
    });
  });

  // Serve hashed assets + public files. `serveStatic` calls next() on
  // miss, so unknown paths fall through to the SPA fallback below.
  app.use(
    "/*",
    serveStatic({
      root: webRoot,
      rewriteRequestPath: (path) => (path === "/" ? "/index.html" : path),
    }),
  );
  // Any non-API, non-static path returns index.html so the SPA router
  // can handle the route (`/dashboard`, `/login`, …).
  app.get("/*", (c) => c.html(readIndexHtml(webRoot)));
}

let cachedIndexHtml: { webRoot: string; html: string } | null = null;
function readIndexHtml(webRoot: string): string {
  if (cachedIndexHtml?.webRoot === webRoot) return cachedIndexHtml.html;
  const html = readFileSync(join(webRoot, "index.html"), "utf-8");
  cachedIndexHtml = { webRoot, html };
  return html;
}

export async function startApi(config: ApiConfig, deps: ApiDeps): Promise<ApiHandle> {
  const { app, webchatRuntime } = buildApp(deps, config);

  return await new Promise<ApiHandle>((resolve, reject) => {
    let server: ServerType;
    try {
      server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
        log.info("api listening", { port: info.port, host: config.host });
        resolve({
          port: info.port,
          hasActiveTurns: (sessionId) => webchatRuntime.hasActiveTurns(sessionId),
          close: async () => {
            terminalServer.close();
            liveEvents.close();
            nodeConsole.close();
            desktopProxy.close();
            appWebSocket.close();
            voiceInput.close();
            voiceConversation?.close();
            await webchatRuntime.flushAll();
            // Force-close any active HTTP connections so shutdown is not
            // blocked by in-flight requests (e.g. long-lived SSE streams).
            (server as Server).closeAllConnections?.();
            await new Promise<void>((resolveClose, rejectClose) => {
              server.close((err) => (err ? rejectClose(err) : resolveClose()));
            });
          },
        });
      });
      const terminalServer = attachTerminalServer(
        server as Server,
        deps.db,
        deps.dashboardAccessState,
        {
          onAuthCommandExit: () => {
            void deps.modelAccounts.refresh().catch(() => {});
          },
        },
      );
      const liveEvents = attachLiveEventsServer(
        server as Server,
        deps.db,
        deps.dashboardAccessState,
        {
          subscribeChatStatus: (emit) => webchatRuntime.subscribeStatusEvents(emit),
          hasChatSession: (sessionId) => webchatRuntime.hasStoredSession(sessionId),
          subscribeChatSession: (sessionId, emit) =>
            webchatRuntime.subscribeSessionEvents(sessionId, emit),
          subscribeAppCatalog: (emit) => subscribeCatalogChanges(deps.appCatalog, emit),
          subscribeConciergeActivity: (owner, emit) =>
            deps.concierge?.activity?.subscribe(owner, emit) ?? (() => {}),
          chatTasks: (chatId) => chatTaskEvents(deps, chatId),
        },
        deps.phoneWatching,
        deps.dashboardActivity,
      );
      const nodeConsole = attachNodeConsoleServer(
        server as Server,
        deps.db,
        deps.dashboardAccessState,
      );
      const desktopProxy = attachDesktopProxy(server as Server, deps.db, deps.dashboardAccessState);
      const appWebSocket = attachAppWebSocket(server as Server, deps);
      const voiceInput = attachVoiceInputServer(
        server as Server,
        deps.db,
        deps.voiceInput ?? NO_VOICE_INPUT,
        deps.transcriptionUsage ?? null,
        deps.dashboardAccessState,
      );
      const concierge = deps.concierge;
      const meetings: RunningMeetings = new Map();
      const voiceConversation = deps.speaker
        ? attachVoiceConversationServer(server as Server, deps.db, {
            dashboardAccess: deps.dashboardAccessState,
            listening: deps.voiceInput ?? NO_VOICE_INPUT,
            speaker: deps.speaker,
            ...(deps.liveVoice && concierge
              ? {
                  live: {
                    source: deps.liveVoice,
                    ownerOfChat: (id) => concierge.ownerOfLiveChat(id),
                    resume: (id, actor) => resumeLive(meetings, id, actor),
                    handoff: async (id, prompt, actor) => {
                      const owner = privateOwnerOf(await deps.webchatRepo.getSession(id));
                      return concierge.runTurnInChat(id, prompt, {
                        actor,
                        inputLabel: "Voice request",
                        ...(owner && owner === sessionOwnerKey(actor)
                          ? { pushLevel: "active" as const }
                          : {}),
                      });
                    },
                    store: async (chatId, role, id, text, actor) => {
                      if (role === "user") await deps.voidAccountCodesIn(text);
                      if (!(await webchatRuntime.canSendSpoken(chatId)))
                        throw new Error("Chat is read-only");
                      const parts = [{ type: "text" as const, content: text }];
                      if (role === "user")
                        await deps.webchatRepo.addMessage(
                          id,
                          chatId,
                          role,
                          JSON.stringify(parts),
                          null,
                          actor,
                        );
                      else await deps.webchatRepo.addSentMessage(id, chatId, parts, null);
                    },
                  },
                }
              : {}),
            speaking: () => readSpeakingPick(deps.settingsRepo),
            ...(deps.speakingChanges ? { speakingChanges: deps.speakingChanges } : {}),
            canTalkIn: (chatId) => webchatRuntime.canSendSpoken(chatId),
            send: (chatId, text, inputId, signal, opening) =>
              webchatRuntime.sendSpoken(chatId, text, signal, inputId, opening),
            ...(concierge
              ? {
                  meet: (chatId: string, actor: SessionActor | undefined, line: MeetingLine) =>
                    beginMeeting(
                      {
                        running: meetings,
                        runTurn: (id, prompt, options) =>
                          concierge.runTurnInChat(id, prompt, options),
                        // A line of the chat's own: no turn said it, and the agent does not get it.
                        keep: (id, ms) =>
                          deps.webchatRepo.addBackendMessage(id, uuidv7(), [
                            voiceCallLine(Math.round(ms / 1000)),
                          ]),
                      },
                      chatId,
                      actor,
                      line,
                    ),
                  hangUp: (chatId: string, actor: SessionActor | undefined) =>
                    endMeeting(meetings, chatId, actor),
                }
              : {}),
            ...(deps.phoneWatching
              ? { follow: deps.phoneWatching.watch.bind(deps.phoneWatching) }
              : {}),
            // Only what the agent says: a notice Rome puts in the chat is not read.
            watch: (listener) =>
              deps.webchatRepo.onMessageInserted((message) => {
                const running = webchatRuntime.runningTurn(message.sessionId)?.turnIds ?? [];
                if (message.turnId && running.includes(message.turnId)) listener(message);
              }),
            usage: deps.transcriptionUsage ?? null,
            ...(deps.overSpeechJudges ? { judges: deps.overSpeechJudges } : {}),
          })
        : null;
      server.on("error", (err) => {
        log.error("api server error", { error: err.message });
        reject(err);
      });
    } catch (err) {
      reject(err);
    }
  });
}

export type { ApiConfig, ApiDeps, ApiHandle } from "./deps.js";
