// Fixture data: `kinds` entries of `GET /api/connections` as core answers
// them. The mock server builds its `kinds` here too.

import type { Account, ApiConnection, Kind, Status } from "@/lib/connections-api";
import { KIND_LABELS } from "@/test/kind-labels";

/** Where core starts connecting a kind, or gives an account its access again. */
export const startPath = (idOrKind: string) =>
  `/api/connections/${encodeURIComponent(idOrKind)}/start`;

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

/** The order core lists the kinds in; any other follows, by name. */
const ORDER = [
  "telegram",
  "telegram_user",
  "line",
  "whatsapp",
  "linkedin",
  "discord_app",
  "discord",
  "email",
  "feishu",
  "slack_app",
  "agents",
  "github",
  "github_app",
  "google",
  "microsoft",
  "shopify",
];

/** Kinds in the order core lists them. */
export function inCoreOrder(kinds: readonly Kind[]): Kind[] {
  const rank = (kind: Kind) => {
    const index = ORDER.indexOf(kind.kind);
    return index === -1 ? ORDER.length : index;
  };
  return [...kinds].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Kinds that cannot be connected beside each other: GitHub's two ways. */
const EXCLUDES: Record<string, readonly string[]> = {
  github: ["github_app"],
  github_app: ["github"],
};

/** A kind offered under another kind's tile while neither is connected. */
const OFFERED_UNDER: Record<string, { under: string; tile: string; way: string }> = {
  github: { under: "github_app", tile: "GitHub", way: "GitHub (whole account)" },
};

const URGENCY: Record<Status["state"], number> = { broken: 2, "needs-setup": 1, working: 0 };

function mostUrgent(accounts: readonly Account[]): Status | null {
  let worst: Status | null = null;
  for (const { status } of accounts) {
    if (!worst || URGENCY[status.state] > URGENCY[worst.state]) worst = status;
  }
  return worst;
}

/** Where a kind or account starts connecting, or why it cannot here. */
function startOf(connection: ApiConnection, target: string): Kind["connect"] & object {
  if (connection.connect && !connection.connect.available) {
    return {
      unavailable: connection.connect.unavailableReason ?? "This Rome cannot connect it.",
    };
  }
  return { start: startPath(target) };
}

/**
 * The `kinds` core answers for `connections`, by the rules of core's
 * `kindEntries`: one per kind, each with the accounts that give Rome access
 * and the status of the one that most needs the guardian. A kind offers a new
 * account while it has none or takes several, and only while no kind it
 * excludes has an account; GitHub's whole-account way goes
 * under Rome's GitHub App while neither has an account.
 */
export function kindsOf(
  connections: readonly ApiConnection[],
  {
    closed = [],
    icon = () => ({ url: null }),
  }: {
    /** Kinds this Rome no longer offers. */
    closed?: string[];
    icon?: (kind: string) => Kind["icon"];
  } = {},
): Kind[] {
  const byKind = new Map<string, ApiConnection[]>();
  for (const entry of connections) {
    byKind.set(entry.connectionKind, [...(byKind.get(entry.connectionKind) ?? []), entry]);
  }
  const accountsOf = (kind: string) =>
    (byKind.get(kind) ?? [])
      .filter((entry) => entry.id !== null && entry.status !== null)
      .map((entry): Account => {
        const display = Object.values(entry.display).find((value) => value !== null) ?? null;
        const status = entry.status!;
        return {
          id: entry.id!,
          name: display?.displayName ?? null,
          handle: display?.handle ?? display?.email ?? null,
          status,
          ...(status.state === "broken" ? { reconnect: startOf(entry, entry.id!) } : {}),
        };
      });
  const entries = new Map<string, Kind>();
  for (const [kind, ofKind] of byKind) {
    const accounts = accountsOf(kind);
    const offered =
      !closed.includes(kind) &&
      !(EXCLUDES[kind] ?? []).some((other) => accountsOf(other).length > 0);
    if (!offered && accounts.length === 0) continue;
    const first = ofKind[0]!;
    const addable = accounts.length === 0 || first.severalAccounts === true;
    entries.set(kind, {
      kind,
      name: first.kindLabel ?? KIND_LABELS[kind] ?? kind,
      icon: icon(kind),
      origin: "rome",
      status: mostUrgent(accounts),
      connect: offered && addable ? startOf(first, kind) : null,
      accounts,
    });
  }
  for (const [kind, { under, tile, way }] of Object.entries(OFFERED_UNDER)) {
    const entry = entries.get(kind);
    const host = entries.get(under);
    if (!entry || !host || entry.accounts.length > 0 || host.accounts.length > 0) continue;
    entries.delete(kind);
    entries.set(under, {
      ...host,
      name: tile,
      otherWays: [...(host.otherWays ?? []), { ...entry, name: way }],
    });
  }
  return inCoreOrder([...entries.values()]);
}
