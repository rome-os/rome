// The connected mailboxes as something the Concierge can follow, answered in
// this process by their watches (connections/mail-watch.ts). Core collects their
// mail whether or not anyone follows it.

import type { MailWatch } from "../connections/mail-watch.js";
import type { ActionOutcome, WatchProvider, WatchSource } from "./watch-sources.js";

type MailSource = Pick<MailWatch, "kind" | "label" | "topic" | "status" | "ensure">;

/** What a mail follow of an older kind could state. It moves into the person's
 *  words when their follow does. */
const OPTIONS: WatchSource["options"] = [
  {
    key: "recipients",
    label: "Mail sent to",
    type: "enum",
    values: [
      { value: "to_and_cc", label: "Me, or with me in cc" },
      { value: "to", label: "Me directly" },
    ],
    default: "to_and_cc",
  },
  {
    key: "vipSenders",
    label: "Always tell me about these senders",
    type: "list",
    default: [],
    itemHint: "Addresses or domains",
  },
];

async function sectionOf({ kind, label, topic, status }: MailSource) {
  const now = await status();
  return {
    service: kind,
    label,
    status: now.status,
    ...(now.status === "ready" ? { account: now.account } : { statusReason: now.reason }),
    target: null,
    kinds: [
      { kind: "new_mail", label: "New mail", default: true, triggers: [{ eventName: topic }] },
    ],
    options: OPTIONS,
    // Gmail through Composio, which is gone.
    ...(kind === "google" ? { replaces: ["gmail"] } : {}),
  };
}

export function mailWatchProvider(watches: readonly MailSource[]): WatchProvider {
  return {
    appId: "core",
    firstParty: true,
    async call(action, args): Promise<ActionOutcome> {
      if (action === "sources")
        return {
          status: "ok",
          data: { services: [], watch: await Promise.all(watches.map(sectionOf)) },
        };
      const watch = watches.find(({ kind }) => kind === args.source);
      if (action !== "ensure" || !watch)
        return { status: "error", error: `Mail sources have no ${action}.` };
      const answer = await watch.ensure(args.dryRun === true);
      return answer.ok
        ? { status: "ok", data: { subscription: answer.subscription } }
        : { status: "error", error: answer.error };
    },
  };
}
