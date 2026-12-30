// The events of a webhook that an older Rome made, which nobody recorded. Someone may still
// want them, such as an app that follows pull requests, so once Rome takes such a webhook
// over they are subscribed to. Else the webhook would end with the first wait there.
// Contract: docs/architecture/github-watch.md.

import type { EventStore } from "../connection-layer/following.js";
import type { PostedSyncState } from "../posted-events.js";
import { EVERY_EVENT, targetOfKey } from "./events.js";
import type { GithubKept } from "./follow.js";
import { actionSubscriptionId } from "./subscriptions.js";
import { unionEvents } from "./webhooks.js";

type State = PostedSyncState<GithubKept>;

/** Subscribes to the earlier events in `next`, and answers it with them as events that Rome
 *  asked for, so that `github_unsubscribe` ends them. `before` is what is stored. An event it
 *  has like that already is not subscribed to again, as someone may just have ended it. */
export function keepEarlierEvents(
  store: Pick<EventStore, "putSubscription">,
  account: string,
  next: unknown,
  before: unknown,
): unknown {
  const state = next as State;
  const targets = { ...state.data.targets };
  for (const [key, followed] of Object.entries(targets)) {
    const { hook } = followed;
    if (!hook || hook.earlier.length === 0) continue;
    const known = (before as State | null)?.data.targets[key];
    const isKept = (event: string) =>
      known?.hook !== undefined &&
      !known.hook.earlier.includes(event) &&
      (known.events.includes(event) || known.events.includes(EVERY_EVENT));
    for (const event of hook.earlier) {
      if (isKept(event)) continue;
      const args = targetOfKey(key);
      store.putSubscription({
        id: actionSubscriptionId(account, args, event),
        service: "github",
        account,
        event,
        args,
      });
    }
    targets[key] = {
      ...followed,
      events: unionEvents(followed.events, hook.earlier),
      hook: { ...hook, earlier: [] },
    };
  }
  return { ...state, data: { ...state.data, targets } };
}
