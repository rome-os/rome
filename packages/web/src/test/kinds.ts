// Fixture data: `kinds` entries of `GET /api/connections` as core answers
// them. The mock server builds its `kinds` here too.

import { KIND_EXCLUDES, compareKinds, kindEntries } from "@rome/api-types/connection-kind-entries";
import type { Account, ApiConnection, Kind } from "@/lib/connections-api";
import { KIND_LABELS } from "@/test/kind-labels";

export { startPath } from "@rome/api-types/connection-kind-entries";
import { startPath } from "@rome/api-types/connection-kind-entries";

/** A kind of Rome's own, connectable, with no account unless given. */
export function kindOf(kind: string, overrides: Partial<Kind> = {}): Kind {
  const accounts = overrides.accounts ?? [];
  return {
    kind,
    name: KIND_LABELS[kind] ?? kind,
    icon: { url: null },
    origin: kind.startsWith("composio:") ? "composio" : "rome",
    status: accounts[0]?.status ?? null,
    connect: { start: startPath(kind) },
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

/**
 * The `kinds` core answers for `connections`, by core's own rules. `closed`
 * names kinds this Rome no longer offers.
 */
export function kindsOf(
  connections: readonly ApiConnection[],
  { closed = [] }: { closed?: readonly string[] } = {},
): Kind[] {
  return kindEntries(connections, {
    excludesOf: (kind) => KIND_EXCLUDES[kind] ?? [],
    offers: (kind) => !closed.includes(kind),
  });
}
