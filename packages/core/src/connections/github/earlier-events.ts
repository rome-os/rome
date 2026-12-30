// The events of a webhook that an older Rome made, which nobody recorded. Someone may still
// want them, such as an app that follows pull requests, so once Rome takes such a webhook
// over they are subscribed to. Else the webhook would end with the first wait there.
// Contract: docs/architecture/github-watch.md.

import type { EventStore } from "../connection-layer/following.js";
import type { PostedSyncState } from "../posted-events.js";
import { targetOfKey } from "./events.js";
import type { GithubKept } from "./follow.js";
import { actionSubscriptionId } from "./subscriptions.js";

/** By target, the events of its webhook that Rome did not ask for. */
const earlierIn = (state: unknown): Record<string, readonly string[]> =>
  Object.fromEntries(
    Object.entries((state as PostedSyncState<GithubKept> | null)?.data.targets ?? {}).map(
      ([key, { hook }]) => [key, hook?.earlier ?? []],
    ),
  );

/** Subscribes to the earlier events in `state` that `before` did not have. `github_unsubscribe`
 *  ends them, and they are not found new again then. */
export function keepEarlierEvents(
  store: Pick<EventStore, "putSubscription">,
  account: string,
  state: unknown,
  before: unknown = null,
): void {
  const known = earlierIn(before);
  for (const [key, events] of Object.entries(earlierIn(state)))
    for (const event of events) {
      if (known[key]?.includes(event)) continue;
      const args = targetOfKey(key);
      store.putSubscription({
        id: actionSubscriptionId(account, args, event),
        service: "github",
        account,
        event,
        args,
      });
    }
}
