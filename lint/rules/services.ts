// Import rule for the folders of services, such as connections/gmail/ and
// connections/kinds/slack-app/. The rest of core reaches a service through the
// connection layer, so a change to one service stays in its folder.
// rules/kinds.ts holds the kinds in CONNECTION_KINDS to stricter rules.

import type { ImportRule, ListedCrossing } from "../import-rules.js";
import { CONNECTION_KINDS } from "./kinds.js";

const CONNECTIONS = "connections/";

/**
 * The folders of connections/ that belong to no single service. Any other
 * folder there is a service's, so the rule covers a new service from its first
 * file.
 */
const SHARED_FOLDERS: ReadonlySet<string> = new Set([
  "actor",
  "connection-layer",
  "inbound",
  "messaging",
  "oauth",
  "outbound",
  "setup",
]);

/** The files that register services and build what they need. */
const REGISTERS_SERVICES: ReadonlySet<string> = new Set([
  "index.ts",
  "wiring/connection-kinds.ts",
  "connections/oauth/descriptor.ts",
  "connections/oauth/oauth-providers.ts",
]);

const isTest = (path: string) => /\.test\.tsx?$/.test(path) || path.startsWith("test/");

/** Services that have a second folder, by the name of that folder. */
const SECOND_FOLDERS: Readonly<Record<string, string>> = {
  "github-app": "github",
  "discord-app": "discord",
  "slack-app": "slack",
  "telegram-user": "telegram",
};

/** The service whose folder holds `path`, or null outside every such folder. */
function serviceOf(path: string): string | null {
  if (!path.startsWith(CONNECTIONS)) return null;
  const folders = path.slice(CONNECTIONS.length).split("/").slice(0, -1);
  const folder = folders[0] === "kinds" ? folders[1] : folders[0];
  if (folder === undefined || SHARED_FOLDERS.has(folder)) return null;
  return SECOND_FOLDERS[folder] ?? folder;
}

export const serviceRules: ImportRule[] = [
  {
    name: "service-folders-stay-closed",
    description: `Code reaches a service through the connection layer, which checks its state and approval, so no file outside a service's folder in ${CONNECTIONS} imports from it, type-only imports included. A kind's index.ts is open to all. Only ${[...REGISTERS_SERVICES].join(", ")} register services and may import more. Tests and the test kit in test/ may too.`,
    rejects: (imp) => {
      if (imp.kind !== "file" || REGISTERS_SERVICES.has(imp.from) || isTest(imp.from)) return false;
      const service = serviceOf(imp.to);
      if (service === null || CONNECTION_KINDS.includes(service)) return false;
      if (/^connections\/kinds\/[^/]+\/index\.ts$/.test(imp.to)) return false;
      return serviceOf(imp.from) !== service;
    },
  },
];

/** Files that still import a service's folder, with the files they import there. */
const PENDING: ReadonlyArray<{ from: readonly string[]; to: readonly string[]; why: string }> = [
  {
    from: ["api/deps.ts", "api/routes/connections.ts"],
    to: ["connections/github-app/install.ts", "connections/notion/pages.ts"],
    why: "Settings lists GitHub App installations and Notion pages through each service's own reader.",
  },
  {
    from: ["connections/agent-tools.ts"],
    to: ["connections/github-app/install.ts"],
    why: "The agent's connection tools tell it where the GitHub App is installed.",
  },
  {
    from: ["api/deps.ts", "db/repositories/github-webhooks.ts"],
    to: ["connections/github/former-urls.ts"],
    why: "What takes deliveries at the URLs an older Rome gave out names what it needs of the API and the database.",
  },
  {
    from: ["api/routes/app-api.ts"],
    to: ["connections/github/events.ts"],
    why: "A delivery on this Rome's own address is told by GitHub's header.",
  },
  {
    from: ["db/repositories/github-app-watches.ts"],
    to: ["connections/github/events.ts", "connections/github/subscriptions.ts"],
    why: "What an older Rome followed through the GitHub App becomes subscriptions under the ids GitHub's action gives.",
  },
  {
    from: ["app-host/github-watch-calls.ts"],
    to: ["connections/github/watch-actions.ts"],
    why: "The app worker registers GitHub's subscribe actions and runs them in the main process.",
  },
  {
    from: ["sync/git-source.ts"],
    to: ["connections/github/kind.ts"],
    why: "Memory sync reads the GitHub account from the profile the grant stores.",
  },
  {
    from: ["api/routes/discord-cli.ts"],
    to: ["connections/kinds/discord-app/descriptor.ts"],
    why: "The Discord command line tells Rome's bot from the guardian's own bot by its kind.",
  },
  {
    from: ["app-host/chat-writes.ts", "connections/recorded-sends.ts"],
    to: ["connections/kinds/email/email-markdown.ts"],
    why: "An email sent as HTML is recorded as the Markdown that Email's converter makes.",
  },
  {
    from: ["app-host/connection-calls.ts", "app-host/service-proxies.ts"],
    to: ["connections/kinds/email/email-control.ts"],
    why: "Apps hand in inbound email through types that Email declares.",
  },
  {
    from: ["api/routes/assistants.ts", "chats/answering/listener.ts"],
    to: ["connections/kinds/agents/descriptor.ts"],
    why: "Chats with other people's agents are found, and never stopped by a message, by the kind.",
  },
  {
    from: [
      "api/routes/assistants.ts",
      "chats/accounts/agent-names.ts",
      "chats/accounts/agents-accounts.ts",
    ],
    to: ["connections/kinds/agents/rome-cloud-agents.ts"],
    why: "Other people's agents are listed and labelled through the client of the agents kind.",
  },
  {
    from: ["chats/history/whatsapp-history.ts", "db/repositories/whatsapp-store.ts"],
    to: ["connections/kinds/whatsapp/whatsapp-sync.ts"],
    why: "WhatsApp's synced history is stored and read in types that its sync declares.",
  },
];

/** Crossings that remain until their ticket lands. */
export const serviceCrossings: ListedCrossing[] = PENDING.flatMap(({ from, to, why }) =>
  from.flatMap((file) =>
    to.map((target) => ({
      rule: "service-folders-stay-closed",
      from: file,
      to: target,
      ticket: "#4114",
      why,
    })),
  ),
);
