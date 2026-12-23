// Following takes items from any sender in core, so it knows no sender: not
// Connections, not the mail collector, and not the services a person can follow.
// Those import Following. Type-only imports count.

import type { Import, ImportRule } from "../import-rules.js";

const FOLLOWING = ["concierge/following.ts", "concierge/follow-settings.ts"];
const SENDER_FOLDERS = ["connections", "personal-data"];
const SENDER_FILES = [
  "concierge/composio-services.ts",
  "concierge/connectors.ts",
  "concierge/mail-collector.ts",
  "concierge/service-follows.ts",
  "concierge/watch-sources.ts",
];

export const followingRules: ImportRule[] = [
  {
    name: "following-knows-no-sender",
    description:
      "Following grades and delivers items without knowing what sent them, so concierge/following.ts and concierge/follow-settings.ts import no connection, mail collector, synced personal data or service catalog. A sender calls `send` with items it made itself.",
    rejects: (imp: Import) =>
      imp.kind === "file" &&
      FOLLOWING.includes(imp.from) &&
      (SENDER_FILES.includes(imp.to) || SENDER_FOLDERS.includes(imp.to.split("/")[0])),
  },
];
