// Import rules for Messaging, packages/core/src/connections/messaging/: how Rome
// talks through its own accounts. It treats every chat app alike, so it knows
// one only by the interface in its own adapter.ts. The connections reach it as
// `HeldAccounts`, which connections/held-messaging.ts fills in.

import type { ImportRule } from "../import-rules.js";

const MESSAGING = "connections/messaging/";

/** What Messaging may import of the rest of Connections. */
const ALLOWED: ReadonlySet<string> = new Set([
  "connections/errors.ts",
  "connections/message.ts",
  "connections/types.ts",
]);

const fromMessaging = (from: string): boolean =>
  from.startsWith(MESSAGING) && !/\.test\.tsx?$/.test(from);

export const messagingRules: ImportRule[] = [
  {
    name: "messaging-knows-apps-by-interface",
    description: `Messaging treats every chat app alike, so a file in ${MESSAGING} imports nothing of the rest of connections/ but ${[...ALLOWED].join(", ")}, type-only imports included. No connection kind and no registry. What it needs of a connection goes into HeldAccounts, which connections/held-messaging.ts fills in. Tests may import more.`,
    rejects: (imp) =>
      imp.kind === "file" &&
      fromMessaging(imp.from) &&
      imp.to.startsWith("connections/") &&
      !imp.to.startsWith(MESSAGING) &&
      !ALLOWED.has(imp.to),
  },
  {
    name: "messaging-below-chats",
    description: `Chats and Participation use Messaging, so a file in ${MESSAGING} imports neither, type-only imports included. What a message starts is theirs: hand them the message through Messaging.start.`,
    rejects: (imp) =>
      imp.kind === "file" && fromMessaging(imp.from) && /^(chats|participation)\//.test(imp.to),
  },
];
