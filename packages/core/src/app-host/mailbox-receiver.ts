// An app's receiver for the requests posted to its mailbox endpoint,
// `…/h/abc/apps/<app>` (design: issue #3322, D5). The app gets each as an
// anonymous call to the route it declares in `api.relayWebhook`, and its HTTP
// answer becomes the receiver's.

import type { AppCatalog } from "../apps/catalog.js";
import { appApiRequestOf, type Receiver, statusReceiver } from "../relay/router.js";
import type { AppApiDispatcher } from "./api.js";

/** The receiver of `appId`; null when no installed app by that id declares a
 *  route for its requests. */
export function appMailboxReceiver(
  catalog: Pick<AppCatalog, "listResolved">,
  dispatcher: Pick<AppApiDispatcher, "dispatch">,
  appId: string,
): Receiver | null {
  const route = catalog
    .listResolved()
    .find((app) => app.appId === appId)
    ?.api?.relayWebhook?.split("/")
    .filter(Boolean);
  if (!route) return null;
  return statusReceiver((request) => dispatcher.dispatch(appId, appApiRequestOf(request, route)));
}
