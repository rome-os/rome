# Connections API

What the dashboard and the iOS app read to show and change connections. Core answers every rule about a connection: which kinds Rome offers, what each is called, how each connection stands and what fixes it, and whether another account can be added. A client draws what it reads and works out none of it (rome-os/rome#3259).

## One tile per kind

`GET /api/connections` lists one entry per kind, and a client draws one tile per entry. The accounts of a kind are inside its entry.

```ts
GET /api/connections  →  { kinds: Kind[], connections: ApiConnection[] }
// `connections` is the old per-connection list. It stays for the clients
// that read it today (the connector app) and gains no new field.

interface Kind {
  kind: string;            // "telegram", "github_app", "composio:gmail"
  name: string;            // "Telegram", "Discord (legacy)", "Gmail"
  icon: { url: string | null; darkUrl?: string };
  origin: "rome" | "composio";   // who holds the access: Rome, or Composio
  status: Status | null;   // the account that most needs the guardian; null with no account
  connect: Connect | null; // how to connect a new account; null when none can be added
  otherWays?: Kind[];      // GitHub only: the whole-account way, under Rome's GitHub App
  accounts: Account[];
}

interface Account {
  id: string;              // "conn_…", or "composio:gmail"
  name: string | null;     // "Rome", as the platform names the account
  handle: string | null;   // "@rome_guardian_bot", an email, a phone number
  status: Status;
  reconnect?: Connect;     // only on a broken account: what fixes it
}

type Status =
  | { state: "working" }
  | { state: "needs-setup"; settings: Setting[] }   // each: id, text, url to change it
  | { state: "broken"; reason: "access-refused" | "account-unknown" };

type Connect =
  | { start: string }               // POST this path to start the setup
  | { unavailable: string };        // why this Rome cannot connect it, such as no Rome Cloud
```

What each field replaces in the clients today:

| Field | Rule a client works out today |
|---|---|
| one entry per kind, `accounts` | Telegram's two accounts folded into one card; a tile per account |
| `name` | the dashboard's list of names |
| `status` on the kind | which account's state the tile shows |
| `status` on the account | the state worked out from grants, `accountUnknown` and GitHub installations |
| `connect: null` | deprecated kinds hidden; "Add another account" shown only for some kinds |
| `otherWays` | GitHub's two kinds merged into one tile |
| `origin` | Composio services read from a second API |

A kind that is deprecated is listed only while it has an account, and its `connect` is null. A kind that allows one account has `connect: null` once it has one.

## One connection's detail

`GET /api/connections/:id` answers one account with what only its detail page shows. The list does not carry these.

| Field | What the detail page shows |
|---|---|
| `agent` | Which agent speaks as this account, and the link to change it |
| `chatRules` | Which chat rules this kind lets the guardian set |
| `repositories` | GitHub App only: the repositories it reaches |
| `setup` | A setup still running for this account, so the page picks it up again |

## Changing a connection

| Do | Call |
|---|---|
| Connect, or add another account | `POST kind.connect.start`, then follow the setup it answers |
| Reconnect a broken account | `POST account.reconnect.start` |
| Follow a setup | `GET /api/setups/:cid` until it is done; `POST /api/setups/:cid/input` to answer a form |
| Disconnect | `DELETE /api/connections/:id`, for a Composio service too |

A setup answers what to do next: open a page (a sign-in, an install), fill in a form (a bot token), or wait. The client draws that answer. Shopify's two ways in, and Feishu's QR code or an existing app, are a choice the setup asks, not a client rule.

## Common situations

**Opening the Connections page.** `GET /api/connections`. Each kind with no account goes in Add, with Connect on its tile. A kind with one account shows that account, its status and its fix on the tile. A kind with two or more shows only the kind's name, with a dot when `status` is not working; its detail lists the accounts. Kinds whose `origin` is `composio` sit behind More services.

**Connecting Gmail.** The guardian taps Connect on Gmail: `POST kind.connect.start`. The setup answers a page; the client opens it, and polls the setup until it is done. The next `GET /api/connections` shows Gmail with its account.

**Fixing a broken Telegram bot.** The account's status is `broken` with `access-refused`. The tile shows Reconnect; tapping it calls `POST account.reconnect.start`, and the setup asks for a new bot token.

**A GitHub App that reaches no repository.** The account's status is `needs-setup` with the setting `github-app.install`. The client shows the setting's text and links to its `url`, where the guardian picks repositories. No reconnect.

**Adding a second Telegram bot.** The kind's `connect` is not null, so the detail shows "Add another account", which calls `POST kind.connect.start`. Afterwards the tile shows only "Telegram", and its detail lists both bots.

**A Rome that still has its own Discord bot.** "Discord (legacy)" is listed with its account and `connect: null`, so nothing offers a new one. Disconnecting it removes the tile.

**Disconnecting.** `DELETE /api/connections/:id`. Core ends the connection, or asks Composio to, and the next list no longer has the account.
