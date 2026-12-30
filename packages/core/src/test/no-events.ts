import type { EventsDeps } from "../connections/connection-layer/following.js";

const unused = () => {
  throw new Error("this test follows no events");
};

/** What `RomeConnections` needs for events, for a test that is about something else. */
export const NO_EVENTS: EventsDeps = {
  clients: { onClientChange: () => {}, onDisconnect: () => {} },
  store: {
    subscription: unused,
    subscriptionsTo: unused,
    putSubscription: unused,
    removeSubscription: unused,
    syncStateOf: unused,
    putSyncState: unused,
  },
  transaction: unused,
  publish: unused,
  listen: unused,
};
