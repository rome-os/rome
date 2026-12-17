import type { RomeAppApiHandler, RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import {
  ComposioClient,
  ComposioProjectUnconfirmedError,
  isComposioAuthenticationError,
  isComposioNotFoundError,
} from "./composio-client.js";
import { ensurePinnedProject, livePinDeps, type PinnedProject } from "./composio-project.js";
import { switchProject } from "./composio-project-switch.js";
import {
  composioWebhookTarget,
  ensureComposioWebhookRegistered,
  RelayWebhookUnavailableError,
} from "./composio-webhook.js";
import {
  CliLoginError,
  completeCliLogin,
  listCliProjects,
  logoutCliSession,
  readSessionApiKey,
  startCliLogin,
} from "./composio-login.js";
import { buildCallbackResponse } from "./callback-response.js";
import { CONNECT_CARD_PATH, type ConnectAnswer, toolkitName } from "../connect-widget.js";
import { type ConnectOrigin, CsrfStore, randomToken } from "./csrf.js";
import { EventsRepo, EMITTED_EVENTS_RING_CAP } from "./events-repo.js";
import {
  GITHUB_DELIVERY_HEADER,
  GITHUB_EVENT_HEADER,
  GITHUB_PING_EVENT,
  GITHUB_SIGNATURE_HEADER,
  verifyGithubSignature,
} from "./github-webhook.js";
import {
  processGithubWebhook,
  processVerifiedWebhook,
  publishPendingEvents,
} from "./process-webhook.js";
import {
  GOOGLE_DEPOSIT_HEADER,
  GOOGLE_SIGNATURE_HEADER,
  handleGoogleDeposit,
} from "./google-webhook.js";
import {
  handleMicrosoftDeposit,
  MICROSOFT_DEPOSIT_HEADER,
  MICROSOFT_SIGNATURE_HEADER,
} from "./microsoft-webhook.js";
import { isRelayService, resolveRelayDepositUrl } from "./relay-webhook.js";
import { SettingsStore } from "./settings-store.js";
import { buildTopic } from "./topic.js";
import {
  isRetiredComposioToolkit,
  isRomeManagedToolkit,
  isSupportedToolkit,
  romeManagedConnectHint,
  unsupportedToolkitHint,
  loadConnectorClient,
  ROME_USER_ID,
  subscribeTriggerFeed,
} from "../shared.js";
import { CATALOG } from "../catalog.js";

const APP_ID = "connector";
const EVENTS_DEFAULT_LIMIT = 100;
const EVENTS_MAX_LIMIT = EMITTED_EVENTS_RING_CAP;

// `composio login --key` blocks until the guardian authorizes in their browser.
// Bound the wait so a stalled session doesn't hang the request forever — a
// timeout surfaces as "not authorized yet, retry". The dashboard auto-fires
// completion right after opening the auth tab, so the normal path (authorize in
// the tab) returns in a second or two.
const LOGIN_COMPLETE_TIMEOUT_MS = 60_000;

// The active `login/complete` run, so `login/cancel` (and a superseding
// `login/start`) can abort it. A fresh handler instance is built per request,
// so this must live at module scope to span the start → complete → cancel
// requests. Keyed by `cliKey` so a stale/`keepalive` cancel from an old tab or
// unmount only aborts the run it was issued for — never a newer sign-in that
// has since taken the slot. Single guardian → at most one in flight.
let activeLogin: { cliKey: string; controller: AbortController } | null = null;

// AppApiDispatcher constructs a fresh handler per request, so any state on the
// handler instance is discarded between PUT (handleStartConnector) and CONSUME
// (handleCallback). The OAuth round-trip lives in the user's browser, not in
// the same request, so the CSRF token must survive across requests — hoist
// the store to module scope so it sits in the cached ESM module instead.
const csrfStore = new CsrfStore();

function rawHeader(headers: Record<string, string>, key: string): string | undefined {
  const value = headers[key];
  if (value) return value;
  const lower = key.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: code, message }, { status });
}

function authenticationError(): Response {
  return jsonError(
    401,
    "composio_unauthenticated",
    "Composio authorization is no longer valid. Sign in again.",
  );
}

function trimToUndef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function parseJsonBody<T>(body: Uint8Array | undefined): T | null {
  if (!body || body.byteLength === 0) return null;
  try {
    return JSON.parse(new TextDecoder().decode(body)) as T;
  } catch {
    return null;
  }
}

interface ConnectorBody {
  provider?: string;
  callbackUrl?: string;
  origin?: string;
}

interface FeedBody {
  triggerSlug?: string;
  connectedAccountId?: string;
  config?: Record<string, unknown>;
}

class ComposioApiHandler implements RomeAppApiHandler {
  private readonly settings: SettingsStore;
  private readonly events: EventsRepo;
  private readonly csrf: CsrfStore = csrfStore;

  constructor(private readonly ctx: RomeAppContext) {
    this.settings = new SettingsStore(ctx.db);
    this.events = new EventsRepo(ctx.db);
  }

  async handle(request: RomeAppApiRequest): Promise<Response> {
    const path = request.path.join("/");
    const method = request.method.toUpperCase();

    try {
      if (method === "GET" && (path === "" || path === "status")) {
        return await this.handleStatus();
      }
      if (method === "GET" && path === "catalog") return this.handleCatalog();
      if (method === "POST" && path === "login/start") return await this.handleLoginStart();
      if (method === "POST" && path === "login/complete") {
        return await this.handleLoginComplete(request);
      }
      if (method === "POST" && path === "login/cancel") return this.handleLoginCancel(request);
      if (method === "POST" && path === "logout") return await this.handleLogout();
      if (method === "GET" && path === "webhook/target") return await this.handleWebhookTarget();
      if (method === "GET" && path === "projects") return await this.handleListProjects();
      if (method === "POST" && path === "projects/select") {
        return await this.handleSelectProject(request);
      }
      if (method === "POST" && path === "webhook/register")
        return await this.handleRegisterWebhook();
      if (method === "POST" && path === "connectors") {
        return await this.handleStartConnector(request);
      }
      if (method === "GET" && path === "callback") {
        return await this.handleCallback(request);
      }
      if (request.path[0] === CONNECT_CARD_PATH && request.path.length === 2) {
        if (method === "GET") return await this.handleConnectCardStatus(request.path[1]);
        if (method === "POST") return await this.handleConnectCardEvent(request, request.path[1]);
      }
      if (method === "GET" && path === "connectors") {
        return await this.handleListConnectors();
      }
      if (method === "DELETE" && request.path[0] === "connectors" && request.path.length === 2) {
        return await this.handleDisconnectConnector(request.path[1]);
      }
      if (method === "POST" && path === "feeds") {
        return await this.handleCreateFeed(request);
      }
      if (method === "GET" && path === "feeds") {
        return await this.handleListFeeds();
      }
      if (method === "DELETE" && request.path[0] === "feeds" && request.path.length === 2) {
        return await this.handleDeleteFeed(request.path[1]);
      }
      if (method === "GET" && path === "events") {
        return await this.handleListEvents(request);
      }
      // A service posts to its own path below the route, or, from before it
      // had one, to the route itself (handleWebhook).
      if (
        method === "POST" &&
        request.path[0] === "webhook" &&
        (request.path.length === 1 ||
          (request.path.length === 2 && isRelayService(request.path[1])))
      ) {
        return await this.handleWebhook(request);
      }

      return jsonError(404, "not_found", `Unknown route: ${method} /${path}`);
    } catch (err) {
      // The relay drops terminal 4xx responses. Webhook processing failures must
      // stay retryable even when an upstream lookup rejects Rome's credential.
      if (request.path[0] !== "webhook" && isComposioAuthenticationError(err)) {
        return authenticationError();
      }
      // Retryable: the next request tries to confirm the project again.
      if (err instanceof ComposioProjectUnconfirmedError) {
        return jsonError(503, "composio_project_unconfirmed", err.message);
      }
      this.ctx.log.error("composio api error", {
        method,
        path,
        error: err instanceof Error ? err.message : String(err),
      });
      return jsonError(500, "internal_error", err instanceof Error ? err.message : "unknown error");
    }
  }

  private async loadClient(): Promise<ComposioClient | null> {
    return loadConnectorClient(this.ctx);
  }

  /** The Composio catalog, for Settings › Connections. `romeManaged` marks
   *  the toolkits Rome connects itself: Settings lists those as Rome's own
   *  connections, so it leaves out their catalog entries and the accounts
   *  core bridges into Composio for them. */
  private handleCatalog(): Response {
    const items = CATALOG.map(({ slug, name, scope, glyph }) => ({
      slug,
      name,
      scope,
      glyph,
      // The same set the connect and disconnect routes guard on.
      romeManaged: isRomeManagedToolkit(slug),
      // A leftover Composio account Settings lists so it can be disconnected.
      ...(isRetiredComposioToolkit(slug) ? { retired: true } : {}),
    }));
    return Response.json({ items });
  }

  // Local reads only — the dashboard blocks its first paint on this response,
  // so it must never make a Composio round trip. Key health is asserted where
  // the key is exercised (finalizeLogin pings; connect/list surface auth
  // failures per request).
  private async handleStatus(): Promise<Response> {
    const [apiKey, webhookSecret, webhookEndpointId, relayDepositUrl] = await Promise.all([
      readSessionApiKey(),
      this.settings.get("webhookSecret"),
      this.settings.get("webhookEndpointId"),
      resolveRelayDepositUrl(this.ctx.repositories.settings),
    ]);
    return Response.json({
      appId: APP_ID,
      version: this.ctx.app.version,
      hasKey: Boolean(apiKey),
      webhookRegistered: Boolean(webhookSecret && webhookEndpointId),
      relayConfigured: Boolean(relayDepositUrl),
    });
  }

  /**
   * Start a fresh browser login. The dashboard treats logging in to Composio as
   * one explicit action ("Log in with Composio" / "Re-authorize"), so this stays
   * dumb: always log out any existing session first (the CLI short-circuits
   * `login` while a session is active and would issue no new URL), then hand back
   * the authorization URL plus an opaque `cliKey` the dashboard passes to
   * `POST /login/complete` once the guardian authorizes.
   */
  private async handleLoginStart(): Promise<Response> {
    try {
      // A fresh login supersedes any prior one still blocking on `--key`; abort
      // it so it can't persist a key for the session being replaced.
      activeLogin?.controller.abort();
      activeLogin = null;
      await logoutCliSession();
      const session = await startCliLogin();
      return Response.json({
        loginUrl: session.loginUrl,
        cliKey: session.cliKey,
      });
    } catch (err) {
      return this.mapLoginError(err);
    }
  }

  /**
   * Step 2 of CLI-driven login: complete the authorized session (which persists
   * the issued key into the CLI session — our source of truth), then validate it
   * and re-register the webhook. The guardian must have authorized in
   * the opened tab first — otherwise the CLI blocks and we time out with a
   * `not_authorized` 409 telling them to retry.
   */
  private async handleLoginComplete(request: RomeAppApiRequest): Promise<Response> {
    const body = parseJsonBody<{ cliKey?: string }>(request.body);
    const cliKey = body?.cliKey?.trim();
    if (!cliKey) return jsonError(400, "missing_cli_key", "cliKey is required");
    // The cliKey is spawned as a `composio login --key` argument (array args, no
    // shell — so not an injection vector), but reject anything that isn't the
    // expected opaque token shape to fail fast with a clear error.
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(cliKey)) {
      return jsonError(400, "invalid_cli_key", "cliKey has an unexpected format");
    }

    // Register this run so `login/cancel` can abort it. The `attempt` guard on
    // the client only discards a superseded response; the abort is what stops
    // the server from persisting a key the guardian canceled. Keep it live
    // through persistence — a cancel that lands after the CLI returns but before
    // the settings write must still win — and only clear it once we're done.
    const controller = new AbortController();
    activeLogin?.controller.abort();
    activeLogin = { cliKey, controller };
    try {
      let apiKey: string;
      try {
        apiKey = await completeCliLogin(cliKey, LOGIN_COMPLETE_TIMEOUT_MS, controller.signal);
      } catch (err) {
        return this.mapLoginError(err);
      }
      return await this.finalizeLogin(apiKey, controller.signal);
    } finally {
      if (activeLogin?.controller === controller) activeLogin = null;
    }
  }

  /**
   * Cancel an in-flight browser login: abort the blocking `login --key` run so it
   * exits before reading/persisting a key. Scoped to `cliKey` — a stale cancel
   * (old tab, unmount, or a `keepalive` request that lands late) is ignored
   * unless it names the run currently in flight, so it can't kill a newer
   * sign-in. Idempotent: a no-match or nothing-in-flight just reports ok.
   */
  private handleLoginCancel(request: RomeAppApiRequest): Response {
    const cliKey = parseJsonBody<{ cliKey?: string }>(request.body)?.cliKey?.trim();
    if (cliKey && activeLogin?.cliKey === cliKey) {
      activeLogin.controller.abort();
      activeLogin = null;
    }
    return Response.json({ ok: true });
  }

  /**
   * Finalize a completed CLI login: validate the issued key (ping a low-cost
   * authenticated endpoint), then refresh the project-level webhook. The key
   * itself is NOT stored — `completeCliLogin` already persisted it into the CLI
   * session, which is the single source of truth the app reads live everywhere.
   */
  private async finalizeLogin(apiKey: string, signal?: AbortSignal): Promise<Response> {
    const ping = await new ComposioClient({ apiKey }).ping();
    if (!ping.ok) {
      if (ping.status === 401) return authenticationError();
      return jsonError(502, "composio_unavailable", ping.message);
    }
    const project = await this.pinAtLogin(apiKey);
    // Without a confirmed project, a user key would read and write the webhook
    // of Composio's default project: the stored endpoint could look foreign
    // and be dropped, and a new one written there. Leave both for the next
    // attempt; the login itself stands.
    if (apiKey.startsWith("uak_") && !project) return Response.json({ ok: true });
    const client = new ComposioClient({ apiKey, project });

    // A new Composio project cannot use signing material from the previous one.
    // Drop it before upserting so a failed recovery never leaves the dashboard
    // reporting a webhook that only belongs to the old project.
    const endpointId = await this.settings.get("webhookEndpointId");
    const belongsToCurrentProject = endpointId
      ? await client.webhookSubscriptionExists(endpointId)
      : false;

    // The CLI session has already accepted the key. Do not let a canceled UI
    // interaction make any later webhook writes after that point.
    if (signal?.aborted) {
      return jsonError(409, "login_canceled", "Composio login was canceled.");
    }
    if (endpointId && !belongsToCurrentProject) {
      await this.settings.delete("webhookSecret");
      await this.settings.delete("webhookEndpointId");
    }

    // Re-register on every successful login rather than only when local state
    // is absent. The upsert repairs a new Composio project, an endpoint deleted
    // upstream, a changed relay mailbox address, or a rotated signing secret.
    // Only credential rejection makes login fail. Other webhook failures leave
    // tool access usable and can be retried through the registration button.
    try {
      await this.ensureWebhookRegistered(client);
    } catch (err) {
      if (isComposioAuthenticationError(err)) return authenticationError();
      this.ctx.log.warn("login: webhook registration failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return Response.json({ ok: true });
  }

  /**
   * Pins a project at login when none is pinned, without asking
   * (`ensurePinnedProject`). When pinning fails, the login still succeeds,
   * unpinned, and the next client tries again.
   */
  private async pinAtLogin(apiKey: string): Promise<PinnedProject | null> {
    try {
      return await ensurePinnedProject(livePinDeps(this.ctx, apiKey));
    } catch (err) {
      this.ctx.log.warn("login: composio project pin failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private mapLoginError(err: unknown): Response {
    if (err instanceof CliLoginError) {
      const status =
        err.code === "not_authorized" || err.code === "canceled"
          ? 409
          : err.code === "spawn_failed"
            ? 500
            : 502;
      return jsonError(status, `login_${err.code}`, err.message);
    }
    this.ctx.log.error("composio cli login error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return jsonError(
      500,
      "login_error",
      "Login failed unexpectedly. Check the server logs for details.",
    );
  }

  /**
   * Sign out of Composio: tear down the project webhook endpoint while a usable
   * key is still on hand, then drop the app-owned webhook state and clear the
   * CLI session (the credential) so the next "Sign in" starts from a clean
   * slate. Idempotent — safe to call when nothing is stored.
   */
  private async handleLogout(): Promise<Response> {
    // Signing out works with the project unconfirmed; only the remote cleanup is skipped.
    const client = await this.loadClient().catch((err: unknown) => {
      if (err instanceof ComposioProjectUnconfirmedError) return null;
      throw err;
    });
    const endpointId = await this.settings.get("webhookEndpointId");
    if (client && endpointId) {
      try {
        await client.deleteWebhookEndpoint(endpointId);
      } catch (err) {
        if (!isComposioNotFoundError(err)) {
          this.ctx.log.warn("logout: webhook endpoint delete failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    await this.settings.delete("webhookSecret");
    await this.settings.delete("webhookEndpointId");
    try {
      await logoutCliSession();
    } catch (err) {
      this.ctx.log.warn("logout: cli session logout failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return Response.json({ ok: true });
  }

  private async ensureWebhookRegistered(client: ComposioClient): Promise<{ webhookUrl: string }> {
    return ensureComposioWebhookRegistered({
      client,
      appSettings: this.settings,
      settings: this.ctx.repositories.settings,
    });
  }

  private webhookRegistrationError(err: unknown): Response {
    if (isComposioAuthenticationError(err)) return authenticationError();
    const message = err instanceof Error ? err.message : String(err);
    return jsonError(
      err instanceof RelayWebhookUnavailableError
        ? 409
        : err instanceof ComposioProjectUnconfirmedError
          ? 503
          : 502,
      "webhook_registration_failed",
      message,
    );
  }

  /** Where the Composio project's webhook delivers, apart from `status` because it asks Composio. */
  private async handleWebhookTarget(): Promise<Response> {
    // An unconfirmed project reads as `unknown`, which flags nothing.
    const target = await composioWebhookTarget({
      client: await this.loadClient().catch(() => null),
      settings: this.ctx.repositories.settings,
    });
    return Response.json({ target });
  }

  /**
   * The account's Composio projects for the Settings picker: the pinned one
   * selected, Composio's default marked. A project key reaches one project,
   * so it lists none and says the project is fixed.
   */
  private async handleListProjects(): Promise<Response> {
    const apiKey = await readSessionApiKey();
    if (!apiKey) return jsonError(409, "no_api_key", "Log in to Composio first");
    if (!apiKey.startsWith("uak_")) return Response.json({ fixed: true, items: [] });
    const deps = livePinDeps(this.ctx, apiKey);
    const [projects, fallback] = await Promise.all([
      deps.listProjects(),
      deps
        .clientFor(null)
        .defaultProject()
        .catch(() => null),
    ]);
    // A pinned project the list no longer has was deleted on Composio's side.
    // The pin stays, nothing is selected, and the guardian picks a project,
    // which also moves the webhook and its secret there.
    const pinned = await ensurePinnedProject(deps).catch(() => deps.pin.read());
    return Response.json({
      fixed: false,
      items: projects.map((project) => ({
        id: project.id,
        name: project.name,
        selected: project.id === pinned?.projectId,
        isDefault: project.id === fallback?.projectId,
      })),
    });
  }

  /** Pins another project and moves this Rome's Composio events there (`switchProject`). */
  private async handleSelectProject(request: RomeAppApiRequest): Promise<Response> {
    const projectId = parseJsonBody<{ projectId?: string }>(request.body)?.projectId?.trim();
    if (!projectId) return jsonError(400, "missing_project", "projectId is required");
    const apiKey = await readSessionApiKey();
    if (!apiKey) return jsonError(409, "no_api_key", "Log in to Composio first");
    if (!apiKey.startsWith("uak_")) {
      return jsonError(409, "project_fixed", "This Composio key belongs to one project.");
    }
    const deps = livePinDeps(this.ctx, apiKey);
    try {
      const result = await switchProject(
        {
          pin: deps.pin,
          store: deps.store,
          orgId: deps.orgId,
          listProjects: listCliProjects,
          clientFor: (project) => new ComposioClient({ apiKey, project }),
          registerWebhook: async (client) => {
            await ensureComposioWebhookRegistered({
              client,
              appSettings: this.settings,
              settings: this.ctx.repositories.settings,
            });
          },
        },
        projectId,
      );
      if (result.webhookError) {
        this.ctx.log.warn("project switch: webhook registration failed", {
          error: result.webhookError,
        });
      }
      return Response.json({ ok: true, ...result });
    } catch (err) {
      if (isComposioAuthenticationError(err)) return authenticationError();
      return jsonError(
        502,
        "project_switch_failed",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async handleRegisterWebhook(): Promise<Response> {
    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");
    try {
      const { webhookUrl } = await this.ensureWebhookRegistered(client);
      return Response.json({ ok: true, webhookUrl });
    } catch (err) {
      return this.webhookRegistrationError(err);
    }
  }

  private async handleStartConnector(request: RomeAppApiRequest): Promise<Response> {
    const body = parseJsonBody<ConnectorBody>(request.body);
    const provider = body?.provider?.trim();
    if (!provider) return jsonError(400, "missing_provider", "provider is required");
    // Only an inline chat-transcript card sends `webchat`; everything else (the
    // dashboard, an omitted field) lands on the dashboard, which stays the safe
    // default for any client that doesn't name its origin.
    const origin: ConnectOrigin = body?.origin === "webchat" ? "webchat" : "dashboard";
    const started = await this.startConnection(request, provider, origin, body?.callbackUrl);
    if (started instanceof Response) return started;
    // Already connected — nothing to authorize, so don't hand back a redirect;
    // the dashboard just refreshes its connection list.
    if (started.kind === "existing") return Response.json({ provider, alreadyConnected: true });
    return Response.json({
      authorizationUrl: started.url,
      csrfToken: started.csrfToken,
      provider,
    });
  }

  /** Starts Composio's OAuth for `provider`, or reports it connected. An error
   *  comes back as the response to send. */
  private async startConnection(
    request: RomeAppApiRequest,
    provider: string,
    origin: ConnectOrigin,
    callbackUrlOverride?: string,
  ): Promise<
    Response | { kind: "existing" } | { kind: "redirect"; url: string; csrfToken: string }
  > {
    // Rome-brokered toolkits (e.g. GitHub) are connected in Settings → Connections
    // and bridged into Composio by core. Refuse a Composio OAuth here even though
    // the UI and agent actions already route away — so a stale bundle, replayed
    // connect-card, or direct request can't mint a second, unmanaged connection.
    if (isRomeManagedToolkit(provider)) {
      return jsonError(409, "rome_managed_toolkit", romeManagedConnectHint(provider));
    }

    // Only toolkits in the supported catalog have a Composio managed auth config.
    // Reject anything else before touching Composio so a stale bundle or direct
    // request can't start an OAuth that has nowhere to land.
    if (!isSupportedToolkit(provider)) {
      return jsonError(400, "unsupported_toolkit", unsupportedToolkitHint(provider));
    }

    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");

    try {
      await this.ensureWebhookRegistered(client);
    } catch (err) {
      if (isComposioAuthenticationError(err) || err instanceof ComposioProjectUnconfirmedError) {
        throw err;
      }
      // A webhook is required to receive trigger events, but not to complete an
      // OAuth connection or use Composio tools. Keep the recovery attempt here
      // while allowing the connection flow to proceed; feed creation remains
      // the hard gate below.
      this.ctx.log.warn("connectors.start: webhook registration failed; continuing OAuth", {
        provider,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const authConfigId = await client.ensureAuthConfig(provider);

    const csrfToken = randomToken();
    const callbackUrl =
      callbackUrlOverride?.trim() ?? this.resolveDashboardCallbackUrl(request, csrfToken);

    const outcome = await client.ensureConnection(
      ROME_USER_ID,
      authConfigId,
      provider,
      callbackUrl,
    );
    if (outcome.kind === "existing") return { kind: "existing" };

    this.csrf.put(csrfToken, provider, origin);
    return { kind: "redirect", url: outcome.url, csrfToken };
  }

  /** What the connect card shows under its title: whether the toolkit is
   *  connected yet. */
  private async handleConnectCardStatus(toolkit: string): Promise<Response> {
    const name = toolkitName(toolkit);
    const client = await this.loadClient();
    if (!client) return Response.json({ note: "Sign in to Composio to connect." });
    const found = await client.findActiveConnectedAccount(ROME_USER_ID, toolkit);
    return Response.json({
      note:
        found.kind === "ok"
          ? `${name} is connected.`
          : `${name} isn't connected yet. Press Connect, authorize it in the tab that opens, then press I've authorized.`,
    });
  }

  /** A press on the connect card. Connect opens Composio's authorization page,
   *  or answers the agent when the toolkit is connected already; Check answers
   *  it once the toolkit is connected; Dismiss answers that the guardian
   *  declined. */
  private async handleConnectCardEvent(
    request: RomeAppApiRequest,
    event: string,
  ): Promise<Response> {
    const toolkit = parseJsonBody<{ toolkit?: string }>(request.body)?.toolkit?.trim();
    if (!toolkit) return jsonError(400, "missing_toolkit", "toolkit is required");
    const connected = (): Response =>
      Response.json({ answer: { toolkit, status: "connected" } satisfies ConnectAnswer });

    if (event === "dismiss") {
      return Response.json({ answer: { toolkit, dismissed: true } satisfies ConnectAnswer });
    }
    if (event === "connect") {
      const started = await this.startConnection(request, toolkit, "webchat");
      if (started instanceof Response) return started;
      if (started.kind === "existing") return connected();
      return Response.json({ open: started.url });
    }
    if (event === "check") {
      const client = await this.loadClient();
      if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");
      const found = await client.findActiveConnectedAccount(ROME_USER_ID, toolkit);
      if (found.kind === "ok") return connected();
      return Response.json({ ok: true });
    }
    return jsonError(404, "not_found", `Unknown connect card event: ${event}`);
  }

  private resolveDashboardCallbackUrl(request: RomeAppApiRequest, csrfToken: string): string {
    const forwardedHost =
      rawHeader(request.headers, "x-forwarded-host") ?? rawHeader(request.headers, "host");
    const forwardedProto = rawHeader(request.headers, "x-forwarded-proto") ?? "https";
    if (!forwardedHost) {
      throw new Error("Cannot derive callback URL — forward Host header");
    }
    return `${forwardedProto}://${forwardedHost}/api/apps/${APP_ID}/callback?csrf=${encodeURIComponent(csrfToken)}`;
  }

  private async handleCallback(request: RomeAppApiRequest): Promise<Response> {
    const csrfToken = request.query.get("csrf");
    if (!csrfToken) {
      return jsonError(403, "missing_csrf", "csrf token missing on callback");
    }
    const consumed = this.csrf.consume(csrfToken);
    if (!consumed) {
      return jsonError(403, "csrf_invalid", "csrf token expired or unknown");
    }

    // Don't trust Composio's redirect `status` (it returns "success", not Rome's
    // ACTIVE vocabulary). Resolve the real state of our managed account so the
    // ACTIVE check reflects whether the connection actually landed. This is a
    // live Composio call reached from a browser redirect: a transient failure
    // must still land the guardian on a terminal page (as `failed`), never on a
    // raw 500 from the outer handler.
    const client = await this.loadClient();
    let resolved:
      | { kind: "ok"; id: string }
      | { kind: "none" }
      | { kind: "ambiguous"; ids: string[] };
    try {
      resolved = client
        ? await client.findActiveConnectedAccount(ROME_USER_ID, consumed.provider)
        : { kind: "none" };
    } catch {
      resolved = { kind: "none" };
    }
    return buildCallbackResponse(consumed.origin, consumed.provider, resolved.kind === "ok");
  }

  private async handleListConnectors(): Promise<Response> {
    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");
    const items = await client.listConnectedAccounts(ROME_USER_ID);
    return Response.json({ items });
  }

  private async handleDisconnectConnector(toolkit: string): Promise<Response> {
    const provider = toolkit.trim();
    if (!provider) return jsonError(400, "missing_provider", "toolkit is required");

    // A Rome-managed toolkit's Composio account is the one core bridges from
    // Rome's own connection. Refuse it like the connect route does, so a stale
    // client or direct request can't delete what that bridge relies on.
    if (isRomeManagedToolkit(provider) && !isRetiredComposioToolkit(provider)) {
      return jsonError(
        409,
        "rome_managed_toolkit",
        `${provider} is managed by Rome. Disconnect it in Settings → Connections.`,
      );
    }

    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");

    const { deleted } = await client.disconnectToolkit(ROME_USER_ID, provider);
    this.ctx.log.info("connectors.disconnect", { provider, deleted });
    return Response.json({ ok: true, deleted });
  }

  private async handleCreateFeed(request: RomeAppApiRequest): Promise<Response> {
    const body = parseJsonBody<FeedBody>(request.body);
    const triggerSlug = trimToUndef(body?.triggerSlug);
    if (!triggerSlug) {
      return jsonError(400, "missing_trigger_slug", "triggerSlug is required");
    }

    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");

    try {
      await this.ensureWebhookRegistered(client);
    } catch (err) {
      return this.webhookRegistrationError(err);
    }

    const result = await subscribeTriggerFeed(client, {
      slug: triggerSlug,
      config: body?.config ?? {},
      connectedAccountId: trimToUndef(body?.connectedAccountId),
    });
    if (!result.ok) {
      const status = result.code === "unknown_trigger_slug" ? 400 : 409;
      return jsonError(status, result.code, result.message);
    }

    return Response.json({
      triggerInstanceId: result.triggerInstanceId,
      topic: result.eventName,
    });
  }

  private async handleListFeeds(): Promise<Response> {
    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");

    const items: Array<{
      triggerInstanceId: string;
      provider: string;
      eventType: string;
      topic: string;
      config: Record<string, unknown>;
      updatedAt: string;
    }> = [];
    for (const row of await client.listActiveTriggers()) {
      let provider: string;
      try {
        const type = await client.getTriggerType(row.triggerName);
        provider = type.toolkit.slug.toLowerCase();
      } catch (err) {
        this.ctx.log.warn("triggers.getType failed — skipping row", {
          triggerName: row.triggerName,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const eventType = row.triggerName.toLowerCase();
      items.push({
        triggerInstanceId: row.triggerInstanceId,
        provider,
        eventType,
        topic: buildTopic(provider, eventType),
        config: row.triggerConfig,
        updatedAt: row.updatedAt,
      });
    }

    return Response.json({ items });
  }

  private async handleDeleteFeed(triggerInstanceId: string): Promise<Response> {
    const client = await this.loadClient();
    if (!client) return jsonError(409, "no_api_key", "Log in to Composio first");
    try {
      await client.deleteTrigger(triggerInstanceId);
    } catch (err) {
      // 404 means the trigger is already gone upstream (out-of-band deletion
      // or a double-click) — the desired post-state holds, so treat as ok.
      if (!isComposioNotFoundError(err)) throw err;
      this.ctx.log.info("triggers.delete — upstream already gone", { triggerInstanceId });
    }
    return Response.json({ ok: true });
  }

  private async handleListEvents(request: RomeAppApiRequest): Promise<Response> {
    const topic = request.query.get("topic") ?? undefined;
    const limitRaw = Number.parseInt(request.query.get("limit") ?? "", 10);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, EVENTS_MAX_LIMIT)
        : EVENTS_DEFAULT_LIMIT;
    const rows = await this.events.listEvents({ topic, limit });
    return Response.json({
      items: rows.map((row) => ({
        eventId: row.eventId,
        topic: row.topic,
        provider: row.provider,
        eventType: row.eventType,
        receivedAt: row.receivedAt.toISOString(),
        data: safeParsePayload(row.payloadJson),
      })),
    });
  }

  private async handleWebhook(request: RomeAppApiRequest): Promise<Response> {
    // On a service's own path the path picks its check, whatever the headers
    // say; on the route alone, from before services had paths, the headers do.
    switch (request.path[1]) {
      case "github":
        return await this.handleGithubWebhook(request);
      case "google":
        return await this.handleGoogle(request);
      case "microsoft":
        return await this.handleMicrosoft(request);
      case "composio":
        return await this.handleComposioWebhook(request);
    }

    // Rome Mail rides the same relay/webhook transport but is not a
    // Composio webhook. Rome Cloud stamps `x-rome-mail-source: agentmail` on the
    // deposit (the relay strips only `x-rome-internal-*`, so this marker
    // survives replay). Route those straight into core's `system:email_inbound` action,
    // which verifies the per-inbox HMAC before trusting the body — this branch
    // is pure transport and never authenticates anything itself.
    if (rawHeader(request.headers, "x-rome-mail-source") === "agentmail") {
      return await this.handleMailInbound(request);
    }

    // Rome's own GitHub webhook (no Composio): GitHub stamps `X-GitHub-Event` on
    // every delivery. GitHub's own HMAC scheme is checked against the secret
    // `connector:connector_github_subscribe` registered — never Composio's.
    if (rawHeader(request.headers, GITHUB_EVENT_HEADER)) {
      return await this.handleGithubWebhook(request);
    }
    if (rawHeader(request.headers, GOOGLE_DEPOSIT_HEADER) === "1") {
      return await this.handleGoogle(request);
    }
    if (rawHeader(request.headers, MICROSOFT_DEPOSIT_HEADER) === "1") {
      return await this.handleMicrosoft(request);
    }
    return await this.handleComposioWebhook(request);
  }

  // Gmail's announcements for Rome's Google connection, deposited by Rome
  // Cloud's Google gateway and signed with this instance's own secret.
  private async handleGoogle(request: RomeAppApiRequest): Promise<Response> {
    return await handleGoogleDeposit(
      this.ctx,
      request.body ?? new Uint8Array(0),
      rawHeader(request.headers, GOOGLE_SIGNATURE_HEADER),
    );
  }

  // Microsoft Graph's notifications for Rome's Outlook connection, deposited
  // by Rome Cloud's Microsoft gateway and signed with this instance's own secret.
  private async handleMicrosoft(request: RomeAppApiRequest): Promise<Response> {
    return await handleMicrosoftDeposit(
      this.ctx,
      request.body ?? new Uint8Array(0),
      rawHeader(request.headers, MICROSOFT_SIGNATURE_HEADER),
    );
  }

  private async handleComposioWebhook(request: RomeAppApiRequest): Promise<Response> {
    const webhookSecret = await this.settings.get("webhookSecret");
    if (!webhookSecret) {
      // Without a Composio account no webhook can be verified, and none will
      // become verifiable within the drain's retries. Answer 2xx so the drain
      // drops it at once instead of holding the mailbox through its retries.
      this.ctx.log.warn("webhook dropped: Composio is not connected", {});
      return new Response(null, { status: 202 });
    }

    const rawBytes = request.body ?? new Uint8Array(0);
    const rawString = new TextDecoder().decode(rawBytes);

    const webhookId = rawHeader(request.headers, "webhook-id");
    const webhookSignature = rawHeader(request.headers, "webhook-signature");
    const webhookTimestamp = rawHeader(request.headers, "webhook-timestamp");
    if (!webhookId || !webhookSignature || !webhookTimestamp) {
      return new Response(null, { status: 401 });
    }

    // Trigger types are Composio's catalog, the same in every project, so this
    // client needs no pinned project, and a delivery never waits on pinning one.
    const apiKey = await readSessionApiKey();
    if (!apiKey) return new Response(null, { status: 401 });
    const client = new ComposioClient({ apiKey });

    let verified;
    try {
      verified = ComposioClient.verifyWebhook({
        id: webhookId,
        payload: rawString,
        secret: webhookSecret,
        signature: webhookSignature,
        timestamp: webhookTimestamp,
      });
    } catch (err) {
      this.ctx.log.warn("webhook hmac failed", {
        webhookId,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Response(null, { status: 401 });
    }

    const rawPayload = verified.rawPayload ?? safeParseJson(rawString);
    const result = await processVerifiedWebhook(
      this.events,
      async (slug) => {
        try {
          const type = await client.getTriggerType(slug);
          return type.toolkit.slug;
        } catch (err) {
          if (isComposioNotFoundError(err)) return null;
          throw err;
        }
      },
      rawPayload,
      webhookId,
      new Date(),
    );
    this.publishPendingInBackground();
    if (result.kind === "ignored") {
      this.ctx.log.info("webhook ignored", { webhookId, reason: result.reason });
      return Response.json({ ok: true, ignored: result.reason });
    }
    if (result.kind === "deduped") {
      this.ctx.log.info("webhook retry dedup", { eventId: result.event.eventId });
    }
    return Response.json({ ok: true, deduped: result.kind === "deduped" });
  }

  /**
   * Ingest a verified GitHub webhook delivery — Rome's own GitHub event path,
   * zero Composio. Verifies the `X-Hub-Signature-256` HMAC against the secret
   * `connector:connector_github_subscribe` minted and registered on the hook, then emits
   * `provider:event:github.<event>` onto the bus (deduped on GitHub's delivery
   * GUID) so a routine's event-bus trigger fires. A `ping` (GitHub's creation
   * test delivery) is acked without emitting.
   */
  private async handleGithubWebhook(request: RomeAppApiRequest): Promise<Response> {
    const secret = await this.settings.get("githubWebhookSecret");
    if (!secret) {
      // No GitHub hook was registered through Rome, so there is no secret to
      // verify against. Terminal 401: GitHub surfaces it as a failed delivery,
      // the right signal that this instance isn't expecting GitHub webhooks.
      this.ctx.log.warn("github webhook hit before subscribe", {});
      return new Response(null, { status: 401 });
    }

    const rawString = new TextDecoder().decode(request.body ?? new Uint8Array(0));
    const signature = rawHeader(request.headers, GITHUB_SIGNATURE_HEADER);
    if (!(await verifyGithubSignature(rawString, signature, secret))) {
      this.ctx.log.warn("github webhook hmac failed", {});
      return new Response(null, { status: 401 });
    }

    const eventType = rawHeader(request.headers, GITHUB_EVENT_HEADER) ?? "";
    if (eventType === GITHUB_PING_EVENT) {
      return Response.json({ ok: true, ping: true });
    }
    const deliveryId = rawHeader(request.headers, GITHUB_DELIVERY_HEADER);
    if (!eventType || !deliveryId) {
      return new Response(null, { status: 400 });
    }

    const result = await processGithubWebhook(
      this.events,
      safeParseJson(rawString),
      eventType,
      deliveryId,
      new Date(),
    );
    this.publishPendingInBackground();
    if (result.kind === "deduped") {
      this.ctx.log.info("github webhook retry dedup", { eventId: result.event.eventId });
    }
    return Response.json({ ok: true, deduped: result.kind === "deduped" });
  }

  /**
   * Starts an outbox drain without awaiting it. A publish can wait minutes for
   * an action worker, far past a webhook sender's response timeout, so the
   * delivery is acked once its event is stored. Every verified delivery drains,
   * which also retries events an earlier drain left behind.
   */
  private publishPendingInBackground(): void {
    publishPendingEvents(
      this.events,
      (name, args) => this.ctx.runAction(name, args),
      this.ctx.log,
    ).catch((err: unknown) => {
      this.ctx.log.error("event outbox drain failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // Transport-only bridge for inbound Rome Mail: hand the raw deposit body and
  // its HMAC to core's `system:email_inbound` action. We never verify or interpret the
  // mail here — `system:email_inbound`/EmailAdapter own the per-inbox HMAC check and
  // all email semantics. Always ACK 200: a missing/disabled email channel or a
  // bad signature is handled (and dropped) downstream, and a relay retry would
  // not change the outcome.
  private async handleMailInbound(request: RomeAppApiRequest): Promise<Response> {
    const signature = rawHeader(request.headers, "x-rome-mail-signature") ?? "";
    const rawBody = new TextDecoder().decode(request.body ?? new Uint8Array(0));
    try {
      await this.ctx.runAction("system:email_inbound", { rawBody, signature });
    } catch (err) {
      this.ctx.log.error("system:email_inbound transport failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return Response.json({ ok: true });
  }
}

function safeParsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function safeParseJson(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function createApiHandler(ctx: RomeAppContext): RomeAppApiHandler {
  return new ComposioApiHandler(ctx);
}
