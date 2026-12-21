// This app's calls to Composio. Rome Cloud's Composio gateway holds Rome's
// Composio project key, and core is the only part of Rome that calls it
// (`core:composio`): the app names each service by its toolkit, and core acts
// as that service's Composio account. No Composio key or account id reaches
// this app.

import type { RomeAppContext } from "@rome-os/app-runtime";

export const COMPOSIO_ACTION = "core:composio";

/** A refused or failed call, with core's error code: `composio_not_connected`,
 *  `composio_ambiguous`, `composio_unavailable`, `composio_not_found`,
 *  `composio_rate_limited` or `composio_failed`. */
export class ComposioError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ComposioError";
  }
}

export const isComposioNotFoundError = (err: unknown) =>
  err instanceof ComposioError && err.code === "composio_not_found";

/** The only part of a trigger type the app consumes is its toolkit. */
export interface TriggerType {
  slug: string;
  toolkit: { slug: string };
}

/** Lightweight trigger-type row for discovery (connector_event_search). */
export interface TriggerTypeSummary {
  slug: string;
  name: string;
  description: string;
}

/**
 * Full trigger-type definition (connector_event_schema). `config` is the schema
 * of the config a subscribe call must supply; `payload` is the schema of the
 * event a fired trigger delivers. `requiresWebhookEndpointSetup` is true for
 * triggers that won't deliver until a Composio-issued webhook URL is
 * registered with the upstream provider out-of-band.
 */
export interface TriggerSchema {
  slug: string;
  name: string;
  description: string;
  toolkitSlug: string;
  config: Record<string, unknown>;
  payload: Record<string, unknown>;
  requiresWebhookEndpointSetup: boolean;
}

/** One of Rome's active triggers, with the service it fires for. */
export interface ActiveTrigger {
  triggerInstanceId: string;
  triggerName: string;
  /** Null when the trigger's account is gone. */
  toolkit: string | null;
  triggerConfig: Record<string, unknown>;
  updatedAt: string;
}

/** One of Rome's Composio accounts. */
export interface ComposioAccount {
  toolkit: string;
  status: string;
}

/** A tool from Composio's catalog, as an agent picks and calls it. */
export interface SearchedTool {
  slug: string;
  name: string;
  description: string;
  toolkitSlug: string;
  inputParameters: Record<string, unknown>;
}

/** One tool's input and output JSON Schemas, passed through as Composio gives them. */
export interface ToolSchema {
  slug: string;
  name: string;
  description: string;
  toolkitSlug: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

/** A tool run: `ok: false` is the tool itself refusing. */
export interface ExecutedTool {
  ok: boolean;
  data: Record<string, unknown>;
  error: string | null;
}

/** The service's own answer to a proxied request. */
export interface ProxiedResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
  /** A file the service sent, as Composio's download link instead of `data`. */
  binaryData?: unknown;
}

export type ProxyMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD";

interface ToolRow {
  slug: string;
  name: string;
  description: string;
  toolkit: { slug: string };
  input_parameters: Record<string, unknown>;
  output_parameters: Record<string, unknown>;
}

interface TriggerTypeRow {
  slug: string;
  name: string;
  description: string;
  toolkit: { slug: string };
  config: Record<string, unknown>;
  payload: Record<string, unknown>;
  requires_webhook_endpoint_setup?: boolean;
}

/** Trigger types never change for a slug, so each is read once per process. */
const triggerTypes = new Map<string, Promise<TriggerTypeRow>>();

export class Composio {
  constructor(private readonly ctx: Pick<RomeAppContext, "runAction">) {}

  private async call<T>(args: Record<string, unknown>): Promise<T> {
    const result = await this.ctx.runAction(COMPOSIO_ACTION, args);
    if (result.status === "ok") return result.data as T;
    const error = result.status === "error" ? result.error : `Composio call ${result.status}.`;
    const match = /^(composio_[a-z_]+): ?(.*)$/s.exec(error);
    throw new ComposioError(match?.[1] ?? "composio_failed", match?.[2] ?? error);
  }

  /** Rome's accounts, or why Rome cannot reach them. */
  accounts(): Promise<
    { ready: false; reason: string } | { ready: true; accounts: ComposioAccount[] }
  > {
    return this.call({ op: "accounts" });
  }

  /** The page the guardian connects the service on, or `existing`. */
  connect(toolkit: string): Promise<{ kind: "existing" } | { kind: "redirect"; url: string }> {
    return this.call({ op: "connect", toolkit });
  }

  disconnect(toolkit: string): Promise<{ deleted: number }> {
    return this.call({ op: "disconnect", toolkit });
  }

  /** The first page of Composio's tool search, optionally in one toolkit. */
  async searchTools(opts: {
    query: string;
    toolkit?: string;
    limit?: number;
  }): Promise<SearchedTool[]> {
    const { items } = await this.call<{ items: ToolRow[] }>({ op: "search_tools", ...opts });
    return items.map((item) => ({
      slug: item.slug,
      name: item.name,
      description: item.description,
      toolkitSlug: item.toolkit.slug,
      inputParameters: item.input_parameters,
    }));
  }

  async toolSchema(slug: string): Promise<ToolSchema> {
    const tool = await this.call<ToolRow>({ op: "tool", slug });
    return {
      slug: tool.slug,
      name: tool.name,
      description: tool.description,
      toolkitSlug: tool.toolkit.slug,
      input: tool.input_parameters,
      output: tool.output_parameters,
    };
  }

  /** Runs a tool as the service's account. */
  async execute(
    toolkit: string,
    slug: string,
    args: Record<string, unknown>,
  ): Promise<ExecutedTool> {
    const ran = await this.call<{ successful: boolean; data: unknown; error: unknown }>({
      op: "execute",
      toolkit,
      slug,
      arguments: args,
    });
    return {
      ok: ran.successful,
      data: (ran.data ?? {}) as Record<string, unknown>,
      error: typeof ran.error === "string" ? ran.error : null,
    };
  }

  /** Sends a raw request to the service's own API as its account. */
  async proxy(params: {
    toolkit: string;
    endpoint: string;
    method: ProxyMethod;
    body?: unknown;
    query?: Record<string, string | number | boolean>;
    headers?: Record<string, string>;
  }): Promise<ProxiedResponse> {
    const sent = await this.call<ProxiedResponse>({ op: "proxy", ...params });
    return { ...sent, headers: sent.headers ?? {} };
  }

  async triggerTypes(toolkit: string): Promise<TriggerTypeSummary[]> {
    const { items } = await this.call<{ items: TriggerTypeRow[] }>({
      op: "trigger_types",
      toolkit,
    });
    return items.map((item) => ({
      slug: item.slug,
      name: item.name,
      description: item.description,
    }));
  }

  private triggerTypeRow(slug: string): Promise<TriggerTypeRow> {
    const key = slug.toLowerCase();
    let row = triggerTypes.get(key);
    if (!row) {
      row = this.call<TriggerTypeRow>({ op: "trigger_type", slug }).catch((err) => {
        triggerTypes.delete(key);
        throw err;
      });
      triggerTypes.set(key, row);
    }
    return row;
  }

  async triggerType(slug: string): Promise<TriggerType> {
    const row = await this.triggerTypeRow(slug);
    return { slug: row.slug, toolkit: { slug: row.toolkit.slug } };
  }

  async triggerSchema(slug: string): Promise<TriggerSchema> {
    const t = await this.triggerTypeRow(slug);
    return {
      slug: t.slug,
      name: t.name,
      description: t.description,
      toolkitSlug: t.toolkit.slug,
      config: t.config,
      payload: t.payload,
      requiresWebhookEndpointSetup: t.requires_webhook_endpoint_setup ?? false,
    };
  }

  async triggers(): Promise<ActiveTrigger[]> {
    const { triggers } = await this.call<{
      triggers: {
        trigger: string;
        slug: string;
        toolkit: string | null;
        config: Record<string, unknown> | null;
        updatedAt: string;
      }[];
    }>({ op: "triggers" });
    return triggers.map((row) => ({
      triggerInstanceId: row.trigger,
      triggerName: row.slug,
      toolkit: row.toolkit,
      triggerConfig: row.config ?? {},
      updatedAt: row.updatedAt,
    }));
  }

  /** Arms a trigger whose events go to the mailbox at `depositUrl`, signed
   *  with `depositSecret`. */
  async subscribe(input: {
    toolkit: string;
    slug: string;
    config: Record<string, unknown>;
    depositUrl: string;
    depositSecret: string;
  }): Promise<{ triggerInstanceId: string }> {
    const { trigger } = await this.call<{ trigger: string }>({ op: "subscribe", ...input });
    return { triggerInstanceId: trigger };
  }

  /** Tells Rome Cloud where every trigger's events go, and their signing secret. */
  async mailbox(depositUrl: string, depositSecret: string): Promise<void> {
    await this.call({ op: "mailbox", depositUrl, depositSecret });
  }

  async unsubscribe(triggerInstanceId: string): Promise<void> {
    await this.call({ op: "unsubscribe", trigger: triggerInstanceId });
  }
}
