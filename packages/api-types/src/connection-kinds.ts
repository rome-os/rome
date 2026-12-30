// Wire types of `GET /api/connections` by kind: one entry per kind of
// connection, with its accounts, which the dashboard and the iOS app draw one
// tile each. The server is packages/core/src/api/routes/connection-kinds.ts.
// Vocabulary: docs/design/connections.md.
//
// Released iOS builds read this shape, so it only ever gains fields: never
// rename or remove one, or change its type.

/** One setting on the platform that stops some or all of what a connection
 *  does, with where the guardian changes it. */
export interface NeededSetting {
  /** Which setting, as `<kind>.<setting>` such as `github-app.install`, so a
   *  client words it in its own language. */
  id: string;
  /** The values its wording names, such as the GitHub account's `login`. */
  params: Record<string, string>;
  /** The setting in English, for a client that knows no wording for `id`. */
  text: string;
  /** The platform's page where it is changed, or null when the platform
   *  names none. */
  url: string | null;
  /** The page's name as `text` says it, such as "Response settings". A
   *  client links that part of the text, and links all of it without one. */
  page?: string;
}

/** A community the account is in, such as a Discord server Rome's bot was
 *  added to, as its platform names it now. */
export interface Community {
  id: string;
  name: string;
}

/** A link that opens a chat with the account on its platform, such as LINE's
 *  add-friend link, with its QR code for a phone to scan. */
export interface ChatLink {
  url: string;
  /** The QR code of `url`, as a `data:` image URL, when Rome could draw it. */
  qr?: string;
}

/** Why only reconnecting fixes a broken connection. */
export type BrokenReason =
  /** The platform stopped accepting the access. */
  | "access-refused"
  /** The access works, but Rome cannot tell which account it reaches. */
  | "account-unknown"
  /** The access works, but lacks a permission that some of the kind's tools need,
   *  as when the person left it out at the sign-in. The other tools still run. */
  | "permission-missing";

/** How a connection stands: working, needs setup, or broken. */
export type ConnectionStatus =
  | { state: "working" }
  | { state: "needs-setup"; settings: NeededSetting[] }
  | { state: "broken"; reason: BrokenReason };

/** Where a connection is finished when not every client can: `"web"` on the
 *  dashboard, which a phone can open too, as for a setup that asks for a
 *  form; `"computer"` on the dashboard from a device apart from the phone,
 *  as for a QR code the phone's own app must scan. */
export type FinishesOn = "web" | "computer";

/** How a client starts connecting: POST `start`, or why this Rome cannot. */
export type ConnectStart = { start: string } | { unavailable: string };

/** Asks Rome to connect a service by its address: the body a client POSTs to
 *  `addByUrl.start` of `GET /api/connections`, which answers as every start
 *  does. That answer has no `addByUrl` where this Rome adds none. */
export interface AddServiceRequest {
  /** The service's full URL, as the guardian gave it. It can hold a key. */
  address: string;
  /** What the guardian calls it. Rome names its one account so too. */
  name: string;
  /** The dashboard's origin, where a sign-in brings the guardian back to. */
  returnOrigin?: string;
  /** The chat that asked for the service, told once it connects. */
  chatId?: string;
}

/** What a kind of connection lets the agent do, as its page says it, in the
 *  reader's language: the request's `Accept-Language`, else the guardian's
 *  language, else English. */
export interface KindAbout {
  /** What Rome does with it, in one or two sentences, for a page that says it
   *  under the kind's name. Absent for a service added by its address. */
  summary?: string;
  /** One thing it lets the agent do per line, in order. */
  lines: string[];
  /** How the guardian gives the access and takes it back, and what Rome
   *  never does with it, for a kind that says so. */
  note?: string;
}

/** The part of an account Rome reaches, where the guardian can limit it: the
 *  repositories of Rome's GitHub App, the pages shared on Notion. */
export interface AccountReach {
  of: "repositories" | "pages";
  /** One for each owner that limits it alone, such as a GitHub organization.
   *  Empty while the service has not said. */
  parts: ReachPart[];
  /** Where it is changed: a page of the service, or a setup to POST, which
   *  signs in again. Null while Rome Cloud does not name the page. */
  change: { url: string } | { start: string } | null;
}

export interface ReachPart {
  /** Named only when there are several. */
  owner: string | null;
  /** Everything, or the first few names and how many more. `more` is null when
   *  there are more but not counted, and `names` when the service named none.
   *  `names` is empty when nothing is shared, and holds "" for an untitled page. */
  chosen: "all" | { names: string[] | null; more: number | null };
}

export interface AccountEntry {
  id: string;
  /** The account as the platform names it, such as "Rome". */
  name: string | null;
  /** The account's handle, email or number, such as "@rome_guardian_bot". */
  handle: string | null;
  status: ConnectionStatus;
  /** Only for a service the guardian added by its address: the host this account
   *  is at. Another account can be at another. */
  host?: string;
  /** Only on a broken account: what fixes it. For a kind with a `host`, the
   *  body a client POSTs may carry `address`, the service's new full URL. */
  reconnect?: ConnectStart;
  /** Only on an account of a kind with a `host` that is not broken: where a
   *  client POSTs `address`, the service's new full URL, once the service has
   *  moved. A broken one takes it at `reconnect`. */
  changeAddress?: ConnectStart;
  /** Only while Rome is still asking the platform how the account stands,
   *  as right after Rome's GitHub App connects and before GitHub says which
   *  repositories it reaches. Its status may change within seconds, so a
   *  client showing it reads the list again soon. */
  checking?: true;
  /** Settings Rome cannot read on the platform, named with where they are
   *  changed, for the guardian to make sure of. They never change `status`. */
  settingsToCheck?: NeededSetting[];
  /** How to open a chat with the account, where its platform has a link. */
  chatLink?: ChatLink;
  /** What Rome reaches of the account, for a kind whose guardian limits it.
   *  Absent on a broken account, and for a GitHub App installed nowhere, which
   *  `status` says. */
  reach?: AccountReach;
  /** What the account lets the agent do, for a kind whose lines name the
   *  account, as "Reply when people message @rome_bot". A client that
   *  lists the lines shows these on the account's page instead of the kind's. */
  about?: KindAbout;
  /** The communities the account is in, for a kind whose account is told
   *  apart by them rather than by its own name, as Rome's Discord bot is by
   *  its servers. Absent for every other kind, and while Rome has not read
   *  them yet. A client names the account by them. */
  communities?: Community[];
}

/** An account as its platform tells it apart, such as "Rome (@rome_bot)". Null
 *  where the platform says neither. */
export function accountTitle({
  name,
  handle,
}: Pick<AccountEntry, "name" | "handle">): string | null {
  if (name && handle && name !== handle) return `${name} (${handle})`;
  return name ?? handle;
}

export interface KindEntry {
  kind: string;
  name: string;
  icon: { url: string | null; darkUrl?: string };
  /** Only for a service the guardian added by its address: the address's host,
   *  the one part of it a client may show, as the rest can hold a key. */
  host?: string;
  /** Who holds the access the guardian gave: Rome, or Composio. */
  origin: "rome" | "composio";
  /** The state of the account that most needs the guardian; null with no account. */
  status: ConnectionStatus | null;
  /** How to connect a new account; null when no new account can be added. */
  connect: ConnectStart | null;
  /** Another kind that reaches the same account, offered under this one. */
  otherWays?: KindEntry[];
  /** Where accounts of the kind are connected and managed when not every
   *  client can: a client that cannot finish connecting one, as the iOS app,
   *  neither connects, reconnects nor disconnects one itself, and sends the
   *  guardian to the dashboard. A client meets a value it does not know as
   *  no mark. Absent, any client does all of it. */
  finishesOn?: FinishesOn;
  accounts: AccountEntry[];
  /** What a connection of the kind lets the agent do; absent for a kind
   *  Rome says nothing of, such as a service through Composio. */
  about?: KindAbout;
}
