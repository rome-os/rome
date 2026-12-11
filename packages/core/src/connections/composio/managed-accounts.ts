// The rules for the one Composio account Rome keeps per service, ported from
// the Connector app (rome_apps/connector/src/api/composio-client.ts), which
// still uses its own copy for its tools. Both must name the same user and
// alias, or neither sees the accounts the other connected.

/** The Composio user every account Rome connects belongs to. */
export const ROME_USER_ID = "rome-guardian";

/**
 * The alias on every account Rome connects. Composio keeps an alias unique per
 * user and service, so it marks the one account Rome owns there, and a
 * second connect started at the same time collides on it.
 */
export const ROME_MANAGED_ALIAS = "rome-managed";

/**
 * Composio makes an account the moment it issues the sign-in link, before the
 * guardian allows anything. One the guardian abandoned or refused stays behind
 * as `INITIALIZING`, `INITIATED` or `FAILED`, and is no connection. Every other
 * status means the guardian allowed it at least once.
 */
const NOT_ESTABLISHED = new Set(["INITIALIZING", "INITIATED", "FAILED"]);

export function isEstablishedConnection(status: string): boolean {
  return !NOT_ESTABLISHED.has(status.toUpperCase());
}

export interface ManagedAccount {
  id: string;
  toolkit: string;
  status: string;
}

/** A connected account as Composio lists it. */
export interface AccountRow {
  id: string;
  toolkit: { slug: string };
  status: string;
  alias?: string | null;
}

/** The accounts Rome connected, leaving out abandoned sign-ins and accounts
 *  the guardian connected outside Rome. */
export function toManagedAccounts(rows: AccountRow[]): ManagedAccount[] {
  return rows
    .filter((row) => row.alias === ROME_MANAGED_ALIAS && isEstablishedConnection(row.status))
    .map((row) => ({ id: row.id, toolkit: row.toolkit.slug.toLowerCase(), status: row.status }));
}

/** A connected account reduced to what the connect loop reasons on. */
export interface ConnectAccountRow {
  id: string;
  alias: string | null;
  status: string;
}

/** The Composio calls connecting and disconnecting need. `createLink` throws
 *  what `isAliasConflict` recognizes when the alias is taken. */
export interface ConnectPort {
  listByToolkit(userId: string, toolkit: string): Promise<ConnectAccountRow[]>;
  /** Treats an account already gone as deleted. */
  deleteAccount(id: string): Promise<void>;
  createLink(input: {
    userId: string;
    authConfigId: string;
    alias: string;
    callbackUrl: string;
  }): Promise<{ redirectUrl: string }>;
}

export type ConnectOutcome = { kind: "existing"; id: string } | { kind: "redirect"; url: string };

export class AliasConflictError extends Error {
  constructor(message = "alias already in use") {
    super(message);
    this.name = "AliasConflictError";
  }
}

/** Whether a rejected link names a taken alias. Composio documents no error
 *  shape for it, so a 409 or wording about the alias counts; a wrong match
 *  costs one more round, never a second account. */
export function isAliasConflict(err: unknown): boolean {
  if (err instanceof AliasConflictError) return true;
  if ((err as { status?: unknown })?.status === 409) return true;
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /alias/i.test(text) && /(unique|exist|conflict|taken|duplicate)/i.test(text);
}

/** Whether a Composio call failed because what it named is already gone. */
export function isComposioNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: unknown; statusCode?: unknown; message?: unknown };
  if (e.status === 404 || e.statusCode === 404) return true;
  return typeof e.message === "string" && /\b404\b|not[_ ]found/i.test(e.message);
}

const CONNECT_ATTEMPTS = 3;

/**
 * Brings one service to exactly one account Rome owns: an `ACTIVE` one is
 * kept, anything else under the alias is deleted and a new sign-in link made.
 * A link that loses the alias to a connect running beside it lists again.
 */
export async function reconcileManagedConnection(
  port: ConnectPort,
  params: { userId: string; toolkit: string; authConfigId: string; callbackUrl: string },
): Promise<ConnectOutcome> {
  for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt++) {
    const ours = (await port.listByToolkit(params.userId, params.toolkit)).find(
      (row) => row.alias === ROME_MANAGED_ALIAS,
    );
    if (ours) {
      if (ours.status.toUpperCase() === "ACTIVE") return { kind: "existing", id: ours.id };
      await port.deleteAccount(ours.id);
    }
    try {
      const link = await port.createLink({
        userId: params.userId,
        authConfigId: params.authConfigId,
        alias: ROME_MANAGED_ALIAS,
        callbackUrl: params.callbackUrl,
      });
      return { kind: "redirect", url: link.redirectUrl };
    } catch (err) {
      if (isAliasConflict(err)) continue;
      throw err;
    }
  }
  throw new Error(
    `could not connect ${params.toolkit} on Composio after ${CONNECT_ATTEMPTS} attempts (alias contention)`,
  );
}

/** Deletes every account Rome owns for one service, broken ones too, and
 *  none the guardian connected outside Rome. */
export async function disconnectManagedToolkit(
  port: Pick<ConnectPort, "listByToolkit" | "deleteAccount">,
  params: { userId: string; toolkit: string },
): Promise<{ deleted: number }> {
  const managed = (await port.listByToolkit(params.userId, params.toolkit)).filter(
    (row) => row.alias === ROME_MANAGED_ALIAS,
  );
  for (const row of managed) await port.deleteAccount(row.id);
  return { deleted: managed.length };
}

const API_KEY = "API_KEY";
const DCR_OAUTH = "DCR_OAUTH";

export interface AuthConfigRow {
  id: string;
  status: string;
  toolkit?: { slug?: string | null } | null;
  auth_scheme?: string;
  is_composio_managed?: boolean;
}

/** The enabled sign-in setup to reuse for a service: Composio's own first,
 *  then an API key one, then any the guardian made. */
export function selectReusableAuthConfig(items: AuthConfigRow[], toolkit: string): string | null {
  const key = toolkit.toLowerCase();
  const enabled = items.filter(
    (row) => row.toolkit?.slug?.toLowerCase() === key && row.status === "ENABLED",
  );
  return (
    enabled.find((row) => row.is_composio_managed)?.id ??
    enabled.find((row) => row.auth_scheme === API_KEY)?.id ??
    enabled[0]?.id ??
    null
  );
}

/** The sign-in kind Rome can set up for a service without app credentials,
 *  API key first, or null when the guardian must set one up in Composio. */
export function selectProvisionableAuthScheme(
  details: ReadonlyArray<{ mode: string }> | undefined,
): typeof API_KEY | typeof DCR_OAUTH | null {
  const modes = new Set((details ?? []).map((detail) => detail.mode.toUpperCase()));
  if (modes.has(API_KEY)) return API_KEY;
  if (modes.has(DCR_OAUTH)) return DCR_OAUTH;
  return null;
}
