import { PostedEvents } from "../connections/posted-events.js";

/** The relay side of a Rome that has no relay mailbox. */
export const NO_POSTED_EVENTS = new PostedEvents({
  mailboxUrl: async () => null,
  claimMailbox: () => () => {},
  connectionsTo: () => [],
  hasSyncState: () => false,
  wantedBeside: () => [],
  cloudSecret: () => "cloud",
});
