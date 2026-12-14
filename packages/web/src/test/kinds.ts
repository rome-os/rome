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

/** Kinds shown under another as one of its other ways. */
const OTHER_WAYS: Record<string, string[]> = { github_app: ["github"] };

const STATUS_RANK: Record<Status["state"], number> = { broken: 0, "needs-setup": 1, working: 2 };

/** An account's status, as core works it out from its connection. */
function statusOf(connection: ApiConnection): Status {
  if (connection.state === "broken") return { state: "broken", reason: "access-refused" };
  if (connection.accountUnknown) return { state: "broken", reason: "account-unknown" };
  if (connection.install?.installations === 0) {
    return {
      state: "needs-setup",
      settings: [
        {
          id: "install-github-app",
          params: {},
          text: "Install Rome's GitHub App on a repository.",
          url: connection.install.url,
        },
      ],
    };
  }
  return { state: "working" };
}

/**
 * The `kinds` core answers for `connections`: one per kind of connection,
 * each with its accounts (the connections that give Rome access) and the
 * status of the one that most needs the guardian. GitHub's whole-account way
 * goes under Rome's GitHub App when both are listed.
 */
export function kindsOf(
  connections: readonly ApiConnection[],
  {
    closed = [],
    icon = () => ({ url: null }),
  }: {
    /** Kinds no new account can be added to. */
    closed?: string[];
    icon?: (kind: string) => Kind["icon"];
  } = {},
): Kind[] {
  const names = [...new Set(connections.map((entry) => entry.connectionKind))];
  const build = (kind: string): Kind => {
    const ofKind = connections.filter((entry) => entry.connectionKind === kind);
    const accounts = ofKind
      .filter((entry) => entry.id !== null && entry.state !== null)
      .map((entry): Account => {
        const grant = Object.keys(entry.grants)[0] ?? "";
        const display = entry.display[grant];
        const status = statusOf(entry);
        return {
          id: entry.id!,
          name: display?.displayName ?? null,
          handle: display?.handle ?? display?.email ?? null,
          status,
          ...(status.state === "broken" ? { reconnect: { start: startPath(entry.id!) } } : {}),
        };
      });
    const hint = ofKind.find((entry) => entry.connect)?.connect;
    const otherWays = (OTHER_WAYS[kind] ?? []).filter((way) => names.includes(way)).map(build);
    const worst = [...accounts].sort(
      (a, b) => STATUS_RANK[a.status.state] - STATUS_RANK[b.status.state],
    )[0];
    return {
      kind,
      name: ofKind[0]?.kindLabel ?? KIND_LABELS[kind] ?? kind,
      icon: icon(kind),
      origin: "rome",
      status: worst?.status ?? null,
      connect: closed.includes(kind)
        ? null
        : hint && !hint.available
          ? { unavailable: hint.unavailableReason ?? "Not available on this host." }
          : { start: startPath(kind) },
      ...(otherWays.length > 0 ? { otherWays } : {}),
      accounts,
    };
  };
  const shownUnder = new Set(
    Object.entries(OTHER_WAYS)
      .filter(([kind]) => names.includes(kind))
      .flatMap(([, ways]) => ways),
  );
  return inCoreOrder(names.filter((kind) => !shownUnder.has(kind)).map(build));
}
