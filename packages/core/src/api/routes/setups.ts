// Connection grant HTTP surface. Vocabulary: docs/design/connections.md.
//
// The routes for EVERY connection kind's connect setup (channels + brokered OAuth
// alike); per-kind knowledge lives in the integration descriptor's
// `setup`, never here:
//   POST /api/connections/:id/grants/:name/setup  — start or re-attach
//   POST /api/connections/added                    — start, by a service's address
//   GET  /api/setups/:cid                          — poll state
//   POST /api/setups/:cid/input                    — feed answers to a step
//   POST /api/setups/:cid/cancel                   — cancel
//
// `:id` is a connection id, to fix that connection, or a bare connection kind,
// to connect a new one, which the terminal grant mints. A kind that holds one
// account connects a new one only while it holds none. The setup is keyed by
// (connection id or kind, grant); the manager keeps one active setup for each
// and re-attaches a duplicate start by the same person.

import { Hono, type Context } from "hono";
import { currentChatOwner, currentSessionActor } from "../../access/session-actor.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import { returnOriginOf } from "../../lib/return-origin.js";
import { ADDED_SERVICE_GRANT, alreadyConnectedAs } from "../../connections/added-services.js";
import { startConnectionSetup } from "../../connections/index.js";
import { createRomeCloudOAuthStartUrl } from "../../connections/oauth/rome-cloud-oauth.js";
import type { ApiDeps } from "../deps.js";
import { remoteMcpOffered, kindOffered } from "../kinds-on-trial.js";
import { requireSetupManager, requireConnectionRegistry } from "../helpers.js";
import type { SetupState } from "../../connections/setup/types.js";
import { sourceOwning } from "../connection-source.js";

/** The state as the wire carries it. A finished setup also carries its grant
 *  under `conferral`, the field's old name, because a dashboard tab loaded
 *  before an upgrade still reads it. Remove the alias once those tabs are gone. */
function wireState(state: SetupState) {
  return state.status === "done" ? { ...state, conferral: state.grant } : state;
}

function crossOriginBlocked(c: Context): Response | null {
  if (!isSameOriginMutationRequest(c.req.raw)) {
    return c.json({ error: "Cross-site requests are not allowed." }, 403);
  }
  return null;
}

/** The Rome Cloud account of the person this request runs for, when they
 *  signed in through Rome Cloud: a member, or a guardian whose seat is bound
 *  to a Rome Cloud account. A community account's is an account on its
 *  platform, never one of Rome Cloud's. */
export async function requestRomeCloudAccount(): Promise<string | undefined> {
  const actor = await currentSessionActor();
  return actor?.kind === "visitor" || actor?.kind === "guardian" ? actor.accountId : undefined;
}

/**
 * Who is starting a connect and from which chat, for what Rome posts once it
 * is connected. A client names the chat its connect card is in; Rome checks
 * it is that person's when it posts.
 */
async function originOf(chatId: unknown): Promise<{ owner: string | null; fromChat?: string }> {
  return {
    owner: await currentChatOwner().catch(() => null),
    ...(typeof chatId === "string" && chatId.trim() ? { fromChat: chatId.trim() } : {}),
  };
}

/** What a client sends to start a setup. */
interface StartBody {
  force?: unknown;
  /** The new address of a service added by its address, for a reconnect that
   *  changes it. It can hold a key, so no answer repeats it. */
  address?: unknown;
  returnOrigin?: unknown;
  chatId?: unknown;
}

/** The address a start names, where it names one. */
const addressIn = ({ address }: StartBody) =>
  address === undefined ? {} : { address: typeof address === "string" ? address : "" };

export function setupsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  // Start or re-attach a setup for one grant.
  app.post("/connections/:id/grants/:name/setup", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    const body = await c.req.json<StartBody>().catch((): StartBody => ({}));
    const startedBy = await requestRomeCloudAccount();
    const returnOrigin = returnOriginOf(c.req.header("origin"), body.returnOrigin);
    const outcome = await startConnectionSetup(
      {
        registry: requireConnectionRegistry(deps),
        manager: requireSetupManager(deps),
        offered: kindOffered,
        ...(deps.addedServices ? { addedServices: deps.addedServices } : {}),
      },
      {
        idOrKind: c.req.param("id"),
        grant: c.req.param("name"),
        force: body.force === true,
        ...addressIn(body),
        ...(startedBy ? { startedBy } : {}),
        ...(returnOrigin ? { returnOrigin } : {}),
        ...(await originOf(body.chatId)),
      },
    );
    if (outcome.status === "refused") return c.json({ error: outcome.error }, outcome.code);
    c.header("Cache-Control", "no-store");
    return c.json({ ...outcome.started, state: wireState(outcome.started.state) });
  });

  // Connect what `GET /api/connections` lists: a kind, for a new connection,
  // or a connection, to fix it. The kind's descriptor
  // names the grant, so a client starts from the path it was given.
  app.post("/connections/:idOrKind/start", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    const idOrKind = c.req.param("idOrKind");
    const source = sourceOwning(deps.connectionSources, idOrKind);
    if (source) return source.start(c, idOrKind);
    const registry = requireConnectionRegistry(deps);
    const account = registry.all().find((conn) => conn.id === idOrKind);
    const kind = account?.connectionKind ?? idOrKind;
    const descriptor = registry.getDescriptor(kind);
    if (!descriptor) return c.json({ error: `Unknown connection "${idOrKind}".` }, 404);
    // Shopify starts at its install page, which asks for the store itself.
    if (kind === "shopify") {
      const link = createRomeCloudOAuthStartUrl(kind, {
        reconnect: account?.state() === "broken",
      });
      if (!link.available || !link.connectUrl) {
        return c.json({ error: link.unavailableReason ?? "This Rome cannot connect it." }, 409);
      }
      c.header("Cache-Control", "no-store");
      return c.json({
        connectionKind: kind,
        state: { status: "awaiting-redirect", url: link.connectUrl },
      });
    }
    const body = await c.req.json<StartBody>().catch((): StartBody => ({}));
    const startedBy = await requestRomeCloudAccount();
    const returnOrigin = returnOriginOf(c.req.header("origin"), body.returnOrigin);
    const outcome = await startConnectionSetup(
      {
        registry,
        manager: requireSetupManager(deps),
        offered: kindOffered,
        ...(deps.addedServices ? { addedServices: deps.addedServices } : {}),
      },
      {
        ...(await originOf(body.chatId)),
        idOrKind,
        grant: descriptor.grant,
        // Cancels the live setup and starts over, as the grant's setup route does.
        force: body.force === true,
        ...addressIn(body),
        ...(startedBy ? { startedBy } : {}),
        ...(returnOrigin ? { returnOrigin } : {}),
      },
    );
    if (outcome.status === "refused") return c.json({ error: outcome.error }, outcome.code);
    c.header("Cache-Control", "no-store");
    return c.json({ ...outcome.started, state: wireState(outcome.started.state) });
  });

  // Connect a service by its address, for a new connection. The address may hold
  // a key, so no answer repeats it.
  app.post("/connections/added", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    if (!deps.addedServices || !(await remoteMcpOffered()))
      return c.json({ error: "Unknown connection." }, 404);
    const body = await c.req
      .json<{ address?: unknown; returnOrigin?: unknown; chatId?: unknown }>()
      .catch(() => ({}) as { address?: unknown; returnOrigin?: unknown; chatId?: unknown });
    const startedBy = await requestRomeCloudAccount();
    const returnOrigin = returnOriginOf(c.req.header("origin"), body.returnOrigin);
    const origin = await originOf(body.chatId);
    const prepared = deps.addedServices.prepare(
      typeof body.address === "string" ? body.address : "",
    );
    if (prepared.status === "not_an_address") return c.json({ error: prepared.message }, 400);
    if (prepared.status === "already_added") {
      return c.json({ error: alreadyConnectedAs(prepared.name) }, 409);
    }
    try {
      const outcome = await startConnectionSetup(
        {
          registry: requireConnectionRegistry(deps),
          manager: requireSetupManager(deps),
          offered: kindOffered,
        },
        {
          idOrKind: prepared.id,
          grant: ADDED_SERVICE_GRANT,
          ...(startedBy ? { startedBy } : {}),
          ...(returnOrigin ? { returnOrigin } : {}),
          ...origin,
        },
      );
      if (outcome.status === "refused") return c.json({ error: outcome.error }, outcome.code);
      c.header("Cache-Control", "no-store");
      return c.json({ ...outcome.started, state: wireState(outcome.started.state) });
    } finally {
      prepared.release();
    }
  });

  // Poll a setup's current state.
  app.get("/setups/:cid", (c) => {
    const manager = requireSetupManager(deps);
    const state = manager.state(c.req.param("cid"));
    if (!state) return c.json({ error: "Unknown setup." }, 404);
    c.header("Cache-Control", "no-store");
    return c.json({ state: wireState(state) });
  });

  // Feed the guardian's answers to a setup awaiting input.
  app.post("/setups/:cid/input", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    const manager = requireSetupManager(deps);
    const body = await c.req
      .json<{ answers?: unknown; step?: unknown }>()
      .catch(() => ({}) as { answers?: unknown; step?: unknown });
    const answers =
      body.answers && typeof body.answers === "object" && !Array.isArray(body.answers)
        ? (body.answers as Record<string, string>)
        : {};
    // The form these answers are for; a client that names none answers the
    // one shown now.
    if (body.step !== undefined && !Number.isInteger(body.step)) {
      return c.json({ error: "step must be a whole number." }, 400);
    }
    const step = body.step as number | undefined;
    const pending = manager.provideInput(c.req.param("cid"), answers, step);
    if (!pending) return c.json({ error: "Unknown setup." }, 404);
    const outcome = await pending;
    c.header("Cache-Control", "no-store");
    // Idempotent against late/double delivery: a non-accepted input is a 409 so
    // the client re-polls state rather than retrying.
    return c.json({ ...outcome, state: wireState(outcome.state) }, outcome.accepted ? 200 : 409);
  });

  // Resume a setup suspended at a `redirect` verb, correlated by the OAuth
  // `state` the broker echoes on the return leg (the browser navigated fully
  // away and back, so it cannot carry the `cid`). Used by the dashboard OAuth
  // callback page.
  //
  // This is the SETUP LAYER's own return entry — the layer that unifies channels
  // + connectors into connections. It stays generic (it knows nothing about
  // OAuth): it just hands the leg to whatever setup is parked for this `state`,
  // and that setup's coroutine reaches DOWN to the OAuth redeem *primitive*
  // (`redeemRomeCloudOAuthHandoff`) to do the exchange. Deliberately NOT resumed
  // from `/oauth/redeem`: that route is the OAuth primitive wrapped for the
  // separate SIGN-IN feature (it also issues a guardian session), and entering
  // the higher setup layer through it would invert the layering — the primitive
  // reaching up into the layer above it.
  //
  // `matched:false` signals no setup owns this state (unknown/expired, or a
  // sign-in that never started a setup) — the caller falls through to the
  // sign-in redeem, which shares the same OAuth primitive. A setup that has
  // already taken a leg, or was cancelled holding one, deliberately stays a
  // match with `accepted:false`: the callback page persists in the system
  // browser now, so a reload replays the state, and reading that as sign-in
  // would import the credential by a second path — racing the redemption in
  // flight, or contradicting an explicit cancel.
  app.post("/setups/return", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    const manager = requireSetupManager(deps);
    const body = await c.req
      .json<Record<string, unknown>>()
      .catch((): Record<string, unknown> => ({}));
    const state = typeof body.state === "string" ? body.state.trim() : "";
    if (!state) return c.json({ matched: false, error: "state is required." }, 400);
    // The return-leg payload the suspended coroutine resolves with. `state` rides
    // along so the coroutine can redeem the broker handoff (the redeem is keyed
    // by the same state that minted the PKCE attempt).
    const payload: Record<string, string> = { state };
    for (const key of ["handoff", "code", "iss", "error"]) {
      const value = body[key];
      if (typeof value === "string") payload[key] = value;
    }
    const resumed = manager.provideReturnByState(state, payload);
    c.header("Cache-Control", "no-store");
    if (!resumed) return c.json({ matched: false }, 404);
    const outcome = await resumed.outcome;
    // A non-accepted resume (a race that lost the pending-redirect guard) is a
    // 409 so the caller re-polls rather than retrying.
    return c.json(
      {
        matched: true,
        cid: resumed.cid,
        connectionKind: resumed.connectionKind,
        service: resumed.connectionKind,
        ...outcome,
        state: wireState(outcome.state),
      },
      outcome.accepted ? 200 : 409,
    );
  });

  // Cancel a setup.
  app.post("/setups/:cid/cancel", async (c) => {
    const blocked = crossOriginBlocked(c);
    if (blocked) return blocked;
    const manager = requireSetupManager(deps);
    const pending = manager.cancel(c.req.param("cid"));
    if (!pending) return c.json({ error: "Unknown setup." }, 404);
    const state = await pending;
    c.header("Cache-Control", "no-store");
    return c.json({ state: wireState(state) });
  });

  return app;
}
