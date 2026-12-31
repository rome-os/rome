// What a kind of connection hands the wiring. Each kind's index.ts under
// kinds/ builds one, and the wiring lists them. The layout: DEVELOPMENT.md,
// "Established patterns".

import type { Hono } from "hono";
import type { MessagingAdapter } from "./messaging/adapter.js";
import type { Service } from "./service-adapter.js";

/** One kind of connection, ready to mount. Leaving the kind out is not building this. */
export interface KindMount {
  /** Registered on the connection registry before it loads. Null when this
   *  Rome offers no connection of the kind, as when its config is off. */
  service: Service | null;
  /** The kind its connections are saved as, when that is not the service's id. */
  savedAs?: string;
  /** How Rome talks on its accounts, registered with it. Absent for a kind with no chats. */
  messaging?: MessagingAdapter;
  /** Routes for the dashboard and apps, mounted under /api. */
  routes?: Hono;
  /** The installations of an official app that this Rome is in now, by id
   *  and by the name of their place, as Rome Cloud lists them. Rejects when
   *  Rome Cloud cannot say. Only an official app's kind has this. */
  installations?: () => Promise<Array<{ id: string; name: string }>>;
}

/** A community an official app of Rome is in now, such as a server,
 *  by its installation, and whether someone trusts it. */
export interface ListedCommunity {
  installationId: string;
  name: string;
  trusted: boolean;
}

/** The communities the official apps' kinds listed. `complete` is false when
 *  a kind that might list more could not say, so the list may lack some. */
export interface CommunityListing {
  communities: ListedCommunity[];
  complete: boolean;
}

/** Whether Rome is in the installation now: true when a kind lists it, false
 *  when every kind answered without it, null when a kind that might list it
 *  could not say. The dashboard and the agent both decide by this. */
export function holdsInstallation(listing: CommunityListing, id: string): boolean | null {
  if (listing.communities.some((community) => community.installationId === id)) return true;
  return listing.complete ? false : null;
}
