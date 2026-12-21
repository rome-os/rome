// The services Composio connects for Rome: which are offered, which are
// connected, connecting and disconnecting one, and acting as one. Rome reaches
// Composio only through Rome Cloud's Composio gateway (`gateway.ts`), as this
// instance's own Composio user. A service's connection id is
// `composio:<toolkit>`, one account per service; the Composio account id
// behind it never leaves this module and the Composio actions.

import { SUPPORTED_CONNECTORS } from "@rome-os/app-runtime";
import {
  type ComposioServiceSource,
  composioServices,
} from "@rome/api-types/connection-kind-entries";
import { type ComposioGateway, ComposioGatewayError, RomeCloudUnlinkedError } from "./gateway.js";

export type ComposioService = ComposioServiceSource;

/** Rome's Composio services, from the toolkits the Connector app supports. */
export const COMPOSIO_SERVICES: readonly ComposioService[] = composioServices(SUPPORTED_CONNECTORS);

const ID_PREFIX = "composio:";

/** The id of a Composio service, as its kind and its account carry it. */
export const composioId = (toolkit: string) => `${ID_PREFIX}${toolkit}`;

/** The service an id names, or null when it names none. */
export function composioServiceOf(id: string): ComposioService | null {
  if (!id.startsWith(ID_PREFIX)) return null;
  const toolkit = id.slice(ID_PREFIX.length);
  return COMPOSIO_SERVICES.find((service) => service.toolkit === toolkit) ?? null;
}

export const isComposioId = (id: string) => id.startsWith(ID_PREFIX);

/** A service's account, without Composio's id for it. */
export interface ComposioAccount {
  toolkit: string;
  status: string;
}

/** Rome's accounts on Composio, or why Rome cannot reach them. */
export type ComposioAccounts =
  | { ready: false; reason: string }
  | { ready: true; accounts: ComposioAccount[] };

/** Rome cannot reach its Composio accounts; the message says what fixes it. */
export class ComposioUnavailableError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ComposioUnavailableError";
  }
}

/** The service has no working account, or more than one. */
export class ComposioNotConnectedError extends Error {
  constructor(
    readonly toolkit: string,
    readonly ambiguous = false,
  ) {
    super(
      ambiguous
        ? `More than one ${toolkit} account is connected through Composio. Keep one in Settings → Connections.`
        : `${toolkit} is not connected through Composio.`,
    );
    this.name = "ComposioNotConnectedError";
  }
}

export type ConnectOutcome = { kind: "existing" } | { kind: "redirect"; url: string };

interface GatewayAccount {
  account: string;
  toolkit: string;
  status: string;
}

const isActive = (row: { status: string }) => row.status.toUpperCase() === "ACTIVE";

/** Composio's statuses of an authorization that has not made an account. */
const UNFINISHED = new Set(["INITIALIZING", "INITIATED", "FAILED"]);

export class ComposioConnections {
  constructor(private readonly gateway: ComposioGateway) {}

  /** A gateway call, with Rome Cloud's absence and an unready gateway as
   *  `ComposioUnavailableError`. */
  async call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    try {
      return await this.gateway.call<T>(method, path, body);
    } catch (err) {
      if (err instanceof RomeCloudUnlinkedError) throw new ComposioUnavailableError(err.message);
      if (err instanceof ComposioGatewayError && err.code === "gateway_unconfigured")
        throw new ComposioUnavailableError("Rome's Composio service is not set up yet.");
      throw err;
    }
  }

  private async rows(): Promise<GatewayAccount[]> {
    return (await this.call<{ accounts: GatewayAccount[] }>("GET", "/v1/connections")).accounts;
  }

  /** Rome's accounts of the services Composio can hold. */
  async accounts(): Promise<ComposioAccounts> {
    let rows: GatewayAccount[];
    try {
      rows = await this.rows();
    } catch (err) {
      if (err instanceof ComposioUnavailableError) return { ready: false, reason: err.message };
      throw err;
    }
    const known = new Set(COMPOSIO_SERVICES.map((service) => service.toolkit));
    return {
      ready: true,
      accounts: rows
        // An authorization not finished, or failed, is no account yet.
        .filter((row) => known.has(row.toolkit) && !UNFINISHED.has(row.status.toUpperCase()))
        .map((row) => ({ toolkit: row.toolkit, status: row.status })),
    };
  }

  /** The Composio account a service acts as: its one working account. */
  async account(toolkit: string): Promise<string> {
    const active = (await this.rows()).filter((row) => row.toolkit === toolkit && isActive(row));
    if (active.length !== 1) throw new ComposioNotConnectedError(toolkit, active.length > 1);
    return active[0].account;
  }

  /** The service each of Rome's acting accounts belongs to: the one working
   *  account of a service. A broken account, or one of two, acts for none. */
  async toolkitsByAccount(): Promise<Map<string, string>> {
    const active = (await this.rows()).filter(isActive);
    const count = new Map<string, number>();
    for (const row of active) count.set(row.toolkit, (count.get(row.toolkit) ?? 0) + 1);
    return new Map(
      active.filter((row) => count.get(row.toolkit) === 1).map((row) => [row.account, row.toolkit]),
    );
  }

  /** Starts connecting a service: the Composio page the guardian allows it
   *  on, or `existing` when it is connected already. A broken account of the
   *  service is removed first, so Rome keeps one account per service. */
  async start(service: ComposioService): Promise<ConnectOutcome> {
    const mine = (await this.rows()).filter((row) => row.toolkit === service.toolkit);
    if (mine.some(isActive)) return { kind: "existing" };
    for (const row of mine) await this.remove(row.account);
    const link = await this.call<{ redirectUrl: string }>("POST", "/v1/connections", {
      toolkit: service.toolkit,
    });
    return { kind: "redirect", url: link.redirectUrl };
  }

  /** Disconnects every account of the service, broken ones too. */
  async disconnect(service: ComposioService): Promise<{ deleted: number }> {
    const mine = (await this.rows()).filter((row) => row.toolkit === service.toolkit);
    for (const row of mine) await this.remove(row.account);
    return { deleted: mine.length };
  }

  private async remove(account: string): Promise<void> {
    try {
      await this.call("DELETE", `/v1/connections/${encodeURIComponent(account)}`);
    } catch (err) {
      // Removed meanwhile: what a disconnect wants.
      if (!(err instanceof ComposioGatewayError && err.status === 404)) throw err;
    }
  }
}
