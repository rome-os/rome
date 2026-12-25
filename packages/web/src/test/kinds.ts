// Fixture data: `kinds` entries of `GET /api/connections` as core answers
// them. The mock server builds its `kinds` here too.

import { compareKinds, kindEntries } from "@rome/api-types/connection-kind-entries";
import { accountAbout, kindAbout, withAbout } from "@rome/api-types/connection-about";
import type { KindAbout } from "@rome/api-types/connection-kinds";
import type { Account, ApiConnection, Kind } from "@/lib/connections-api";
import { KIND_LABELS } from "@/test/kind-labels";

export { startPath } from "@rome/api-types/connection-kind-entries";
import { startPath } from "@rome/api-types/connection-kind-entries";

/** What core says a kind does, in English, or one account of it once the
 *  account's name is known, as core writes `about`. */
export function aboutOf(kind: string, account?: string | null): KindAbout | undefined {
  return (
    (account ? accountAbout(kind, { name: account, handle: null }, "en") : undefined) ??
    kindAbout(kind, "en")
  );
}

/** A kind of Rome's own, connectable, with no account unless given, and
 *  what core says it does. */
export function kindOf(kind: string, overrides: Partial<Kind> = {}): Kind {
  const accounts = overrides.accounts ?? [];
  const about = kindAbout(kind, "en");
  return {
    kind,
    name: KIND_LABELS[kind] ?? kind,
    icon: { url: null },
    origin: kind.startsWith("composio:") ? "composio" : "rome",
    status: accounts[0]?.status ?? null,
    connect: { start: startPath(kind) },
    ...(about ? { about } : {}),
    ...overrides,
    accounts,
  };
}

/** A working account. */
export function accountOf(id: string, overrides: Partial<Account> = {}): Account {
  return { id, name: null, handle: null, status: { state: "working" }, ...overrides };
}

/** Kinds in the order core lists them. */
export function inCoreOrder(kinds: readonly Kind[]): Kind[] {
  return [...kinds].sort(compareKinds);
}

/** Kinds whose account is Rome's own, so there is one. */
const ROMES_OWN = ["agents", "discord_app", "email"];

/**
 * The `kinds` core answers for `connections`, by core's own rules. `closed`
 * names kinds this Rome no longer offers.
 */
export function kindsOf(
  connections: readonly ApiConnection[],
  { closed = [] }: { closed?: readonly string[] } = {},
): Kind[] {
  const kinds = kindEntries(connections, {
    offers: (kind) =>
      !closed.includes(kind) &&
      !(
        ROMES_OWN.includes(kind) &&
        connections.some((each) => each.connectionKind === kind && each.id !== null)
      ),
  });
  return withAbout(kinds, "en");
}
