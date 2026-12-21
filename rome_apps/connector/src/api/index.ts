import type { RomeAppApiHandler, RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { Composio, ComposioError, isComposioNotFoundError } from "./composio.js";
import {
  COMPOSIO_DEPOSIT_HEADER,
  COMPOSIO_SIGNATURE_HEADER,
  readComposioDeposit,
} from "./composio-webhook.js";
import { CONNECT_CARD_PATH, type ConnectAnswer, toolkitName } from "../connect-widget.js";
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
  subscribeTriggerFeed,
} from "../shared.js";
import { CATALOG } from "../catalog.js";

const APP_ID = "connector";
const EVENTS_DEFAULT_LIMIT = 100;
const EVENTS_MAX_LIMIT = EMITTED_EVENTS_RING_CAP;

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

/** A failed call to Composio through core, as the route answers it. */
function composioErrorResponse(err: ComposioError): Response {
  const status =
    err.code === "composio_not_connected" || err.code === "composio_ambiguous"
      ? 409
      : err.code === "composio_not_found"
        ? 404
        : err.code === "composio_rate_limited"
          ? 429
          : err.code === "composio_unavailable"
            ? 503
            : 502;
  return jsonError(status, err.code, err.message);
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

interface FeedBody {
  triggerSlug?: string;
  config?: Record<string, unknown>;
}

class ComposioApiHandler implements RomeAppApiHandler {
  private readonly settings: SettingsStore;
  private readonly events: EventsRepo;
  private readonly composio: Composio;

  constructor(private readonly ctx: RomeAppContext) {
    this.settings = new SettingsStore(ctx.db);
    this.events = new EventsRepo(ctx.db);
    this.composio = new Composio(ctx);
  }

  async handle(request: RomeAppApiRequest): Promise<Response> {
    const path = request.path.join("/");
    const method = request.method.toUpperCase();

    try {
      if (method === "GET" && (path === "" || path === "status")) {
        return await this.handleStatus();
      }
      if (method === "GET" && path === "catalog") return this.handleCatalog();
      if (method === "POST" && path === "connectors") {
        return await this.handleStartConnector(request);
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
      if (request.path[0] !== "webhook" && err instanceof ComposioError) {
        return composioErrorResponse(err);
      }
      this.ctx.log.error("composio api error", {
        method,
        path,
        error: err instanceof Error ? err.message : String(err),
      });
      return jsonError(500, "internal_error", err instanceof Error ? err.message : "unknown error");
    }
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

  // Local reads only: the dashboard blocks its first paint on this response,
  // so it must never make a round trip to Composio.
  private async handleStatus(): Promise<Response> {
    const relayDepositUrl = await resolveRelayDepositUrl(this.ctx.repositories.settings);
    return Response.json({
      appId: APP_ID,
      version: this.ctx.app.version,
      relayConfigured: Boolean(relayDepositUrl),
    });
  }

  private async handleStartConnector(request: RomeAppApiRequest): Promise<Response> {
    const provider = parseJsonBody<{ provider?: string }>(request.body)?.provider?.trim();
    if (!provider) return jsonError(400, "missing_provider", "provider is required");
    const started = await this.startConnection(provider);
    if (started instanceof Response) return started;
    // Already connected: nothing to authorize, so no redirect; the dashboard
    // just refreshes its connection list.
    if (started.kind === "existing") return Response.json({ provider, alreadyConnected: true });
    return Response.json({ authorizationUrl: started.url, provider });
  }

  /** Starts Composio's authorization for `provider`, or reports it connected.
   *  The authorization page ends on Rome Cloud's page; the dashboard and the
   *  connect card poll the connection list until the account is active. An
   *  error comes back as the response to send. */
  private async startConnection(
    provider: string,
  ): Promise<Response | { kind: "existing" } | { kind: "redirect"; url: string }> {
    // Rome-brokered toolkits (e.g. GitHub) are connected in Settings → Connections.
    // Refuse a Composio authorization here even though the UI and agent
    // actions already route away, so a stale bundle, replayed connect card, or
    // direct request can't mint a second, unmanaged connection.
    if (isRomeManagedToolkit(provider)) {
      return jsonError(409, "rome_managed_toolkit", romeManagedConnectHint(provider));
    }
    // Only toolkits in the supported catalog have an auth config on Rome
    // Cloud's Composio project.
    if (!isSupportedToolkit(provider)) {
      return jsonError(400, "unsupported_toolkit", unsupportedToolkitHint(provider));
    }
    return await this.composio.connect(provider);
  }

  /** Rome's Composio accounts; a ComposioError when Rome cannot reach them. */
  private async accounts() {
    const listed = await this.composio.accounts();
    if (!listed.ready) throw new ComposioError("composio_unavailable", listed.reason);
    return listed.accounts;
  }

  /** Whether the toolkit has its one active account. */
  private async isConnected(toolkit: string): Promise<boolean> {
    const slug = toolkit.toLowerCase();
    return (await this.accounts()).some(
      (a) => a.toolkit.toLowerCase() === slug && a.status.toUpperCase() === "ACTIVE",
    );
  }

  /** What the connect card shows under its title: whether the toolkit is
   *  connected yet. */
  private async handleConnectCardStatus(toolkit: string): Promise<Response> {
    const name = toolkitName(toolkit);
    return Response.json({
      note: (await this.isConnected(toolkit))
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
      const started = await this.startConnection(toolkit);
      if (started instanceof Response) return started;
      if (started.kind === "existing") return connected();
      return Response.json({ open: started.url });
    }
    if (event === "check") {
      if (await this.isConnected(toolkit)) return connected();
      return Response.json({ ok: true });
    }
    return jsonError(404, "not_found", `Unknown connect card event: ${event}`);
  }

  private async handleListConnectors(): Promise<Response> {
    // A service has at most one account, so the toolkit names it.
    const items = (await this.accounts()).map((a) => ({
      id: a.toolkit,
      toolkitSlug: a.toolkit,
      status: a.status,
    }));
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

    const { deleted } = await this.composio.disconnect(provider);
    this.ctx.log.info("connectors.disconnect", { provider, deleted });
    return Response.json({ ok: true, deleted });
  }

  private async handleCreateFeed(request: RomeAppApiRequest): Promise<Response> {
    const body = parseJsonBody<FeedBody>(request.body);
    const triggerSlug = trimToUndef(body?.triggerSlug);
    if (!triggerSlug) {
      return jsonError(400, "missing_trigger_slug", "triggerSlug is required");
    }

    const result = await subscribeTriggerFeed(this.ctx, {
      slug: triggerSlug,
      config: body?.config ?? {},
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
    const items: Array<{
      triggerInstanceId: string;
      provider: string;
      eventType: string;
      topic: string;
      config: Record<string, unknown>;
      updatedAt: string;
    }> = [];
    for (const row of await this.composio.triggers()) {
      if (!row.toolkit) continue;
      const provider = row.toolkit.toLowerCase();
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
    try {
      await this.composio.unsubscribe(triggerInstanceId);
    } catch (err) {
      // 404 means the trigger is already gone upstream (out-of-band deletion
      // or a double-click): the desired post-state holds, so treat as ok.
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
    if (rawHeader(request.headers, COMPOSIO_DEPOSIT_HEADER) === "1") {
      return await this.handleComposioWebhook(request);
    }
    return new Response(null, { status: 401 });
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
    const deposit = await readComposioDeposit(
      this.ctx,
      request.body ?? new Uint8Array(0),
      rawHeader(request.headers, COMPOSIO_SIGNATURE_HEADER),
    );
    // Terminal 4xx: the relay drops it rather than hold the mailbox.
    if (deposit.kind === "unsigned") {
      this.ctx.log.warn("composio deposit signature failed", {});
      return new Response(null, { status: 401 });
    }
    if (deposit.kind === "malformed") return new Response(null, { status: 400 });

    const webhookId = deposit.id;
    const result = await processVerifiedWebhook(
      this.events,
      async (slug) => {
        try {
          return (await this.composio.triggerType(slug)).toolkit.slug;
        } catch (err) {
          if (isComposioNotFoundError(err)) return null;
          throw err;
        }
      },
      deposit.event,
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
