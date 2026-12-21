// `core:composio`: the Connector app's one way to Composio. The app names a
// service by its toolkit; this action finds the service's Composio account and
// calls Rome Cloud's Composio gateway with it, so no Composio account id
// reaches the app. Only main holds the gateway's credential, so a worker hands
// each call to main (app-host/composio-calls.ts).

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { ComposioGatewayError } from "./gateway.js";
import {
  type ComposioConnections,
  ComposioNotConnectedError,
  ComposioUnavailableError,
  composioServiceOf,
  composioId,
} from "./index.js";

export const COMPOSIO_ACTION = "core:composio";

const toolkit = z.string().regex(/^[a-z0-9_-]{1,64}$/);
const slug = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/);
const record = z.record(z.string(), z.unknown());
const scalars = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

const composioSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("accounts") }).strict(),
  z.object({ op: z.literal("connect"), toolkit }).strict(),
  z.object({ op: z.literal("disconnect"), toolkit }).strict(),
  z
    .object({
      op: z.literal("search_tools"),
      query: z.string().max(500).optional(),
      toolkit: toolkit.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z.object({ op: z.literal("tool"), slug }).strict(),
  z.object({ op: z.literal("execute"), toolkit, slug, arguments: record.optional() }).strict(),
  z
    .object({
      op: z.literal("proxy"),
      toolkit,
      endpoint: z.string().max(2048),
      method: z.string(),
      body: z.unknown().optional(),
      query: scalars.optional(),
      headers: scalars.optional(),
    })
    .strict(),
  z.object({ op: z.literal("trigger_types"), toolkit }).strict(),
  z.object({ op: z.literal("trigger_type"), slug }).strict(),
  z.object({ op: z.literal("triggers") }).strict(),
  z
    .object({
      op: z.literal("subscribe"),
      toolkit,
      slug,
      config: record.optional(),
      depositUrl: z.url(),
      depositSecret: z.string().min(32).max(256),
    })
    .strict(),
  z.object({ op: z.literal("unsubscribe"), trigger: z.string().min(1).max(200) }).strict(),
]);

export type ComposioCall = z.infer<typeof composioSchema>;

const CONFIG = {
  name: COMPOSIO_ACTION,
  type: "system",
  description:
    "The Connector app's calls to Composio through Rome Cloud's Composio gateway, naming each service by its toolkit. Errors start with composio_not_connected, composio_ambiguous, composio_unavailable, composio_not_found, composio_rate_limited or composio_failed. Agents use the connector's actions instead.",
  complexity: "simple",
  speed: "moderate",
  reliability: "high",
  sideEffects: "write",
} as const;

const q = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
};

async function run(composio: ComposioConnections, call: ComposioCall): Promise<unknown> {
  switch (call.op) {
    case "accounts":
      return composio.accounts();
    case "connect":
    case "disconnect": {
      const service = composioServiceOf(composioId(call.toolkit));
      if (!service?.offered) throw new ComposioGatewayError(422, "toolkit_unsupported");
      return call.op === "connect" ? composio.start(service) : composio.disconnect(service);
    }
    case "search_tools":
      return composio.call(
        "GET",
        `/v1/tools${q({ query: call.query, toolkit: call.toolkit, limit: call.limit })}`,
      );
    case "tool":
      return composio.call("GET", `/v1/tools/${encodeURIComponent(call.slug)}`);
    case "execute":
      return composio.call("POST", `/v1/tools/${encodeURIComponent(call.slug)}/execute`, {
        account: await composio.account(call.toolkit),
        arguments: call.arguments ?? {},
      });
    case "proxy": {
      const { op: _, toolkit: service, ...request } = call;
      return composio.call("POST", "/v1/proxy", {
        ...request,
        account: await composio.account(service),
      });
    }
    case "trigger_types":
      return composio.call("GET", `/v1/trigger-types${q({ toolkit: call.toolkit })}`);
    case "trigger_type":
      return composio.call("GET", `/v1/trigger-types/${encodeURIComponent(call.slug)}`);
    case "triggers": {
      const [listed, toolkits] = await Promise.all([
        composio.call<{ triggers: { account: string; [key: string]: unknown }[] }>(
          "GET",
          "/v1/triggers",
        ),
        composio.toolkitsByAccount(),
      ]);
      return {
        triggers: listed.triggers.map(({ account, ...trigger }) => ({
          ...trigger,
          toolkit: toolkits.get(account) ?? null,
        })),
      };
    }
    case "subscribe": {
      const account = await composio.account(call.toolkit);
      // The events of every trigger go to this mailbox: give it again on each
      // subscribe, so a changed mailbox takes effect.
      await composio.call("POST", "/v1/connect", {
        depositUrl: call.depositUrl,
        depositSecret: call.depositSecret,
      });
      return composio.call("POST", "/v1/triggers", {
        slug: call.slug,
        account,
        config: call.config ?? {},
      });
    }
    case "unsubscribe":
      return composio.call("DELETE", `/v1/triggers/${encodeURIComponent(call.trigger)}`);
  }
}

function failure(err: unknown): ActionResult {
  if (err instanceof ComposioNotConnectedError)
    return {
      status: "error",
      error: `${err.ambiguous ? "composio_ambiguous" : "composio_not_connected"}: ${err.message}`,
    };
  if (err instanceof ComposioUnavailableError)
    return { status: "error", error: `composio_unavailable: ${err.message}` };
  if (err instanceof ComposioGatewayError) {
    const code =
      err.status === 404
        ? "composio_not_found"
        : err.status === 429
          ? "composio_rate_limited"
          : "composio_failed";
    return { status: "error", error: `${code}: ${err.message}` };
  }
  return {
    status: "error",
    error: `composio_failed: ${err instanceof Error ? err.message : String(err)}`,
  };
}

export function registerComposioAction(
  actions: Pick<ActionRegistry, "register">,
  composio: ComposioConnections,
): void {
  actions.register({
    config: CONFIG,
    inputSchema: z.toJSONSchema(composioSchema),
    async execute(args) {
      const parsed = composioSchema.safeParse(args);
      if (!parsed.success)
        return { status: "error", error: `composio_failed: ${parsed.error.message}` };
      try {
        return { status: "ok", data: await run(composio, parsed.data) };
      } catch (err) {
        return failure(err);
      }
    },
  });
}

/** The same action in an action worker, handing each call to main. */
export function registerComposioActionProxy(
  actions: Pick<ActionRegistry, "register">,
  forward: (args: Record<string, unknown>) => Promise<ActionResult>,
): void {
  actions.register({
    config: CONFIG,
    inputSchema: z.toJSONSchema(composioSchema),
    execute: (args) => forward(args as Record<string, unknown>),
  });
}
