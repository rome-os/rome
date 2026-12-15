# Rome-managed Notion

Notion proxy calls prefer the Notion connection held by core. Only absence
falls back to Composio, so Notion keeps working on Composio until Rome's
connection is on, as Outlook did before it became Rome-only. A broken
Notion grant does not switch workspaces. Notion event triggers stay on
Composio. The Notion card is opt-in under `SHOW_NOTION_OAUTH` until a live
consent, read, edit and approved write are verified.

Rome Cloud brokers the connection through Rome's public Notion integration.
Notion has no scopes: the integration's capabilities (read, update and insert
content, read and insert comments, user information with email addresses) set
what it may do, and the guardian picks the pages on Notion's consent page. One
authorization is one bot, so the connection's account is the bot's id and its
label is the workspace name. When Notion's token response states a lifetime
(`expires_in`), Rome renews the token through Rome Cloud before it expires.
Notion documents none for a public integration, so a refresh may come back
without an expiry; Rome then renews when Notion refuses the token. That
renewal happens once per grant: a token refused again after a renewal needs
a reconnect.

Core keeps the Notion credential inside its connection Actor, not a token file.
`core:notion_call` allows only listed calls: search, pages, blocks, databases,
data sources, comments and users for reading, and creating pages, changing a
page's properties and appending or changing blocks for editing. Moving a page
or block to the trash (a delete, or `archived` / `in_trash` in a change),
erasing a page's content and posting comments are refused there. They go
through `core:notion_write`, which needs the guardian's approval of each exact
change on the approval card. Before it trashes a block or comments on a page,
the Actor checks that the block's text or the page's title still matches what
the card showed. Replies in a discussion name the discussion by its id only.

One Notion workspace at a time: with two connected, calls are refused until the
guardian keeps one.

The Composio Notion toolkit and this connection share the name `notion` in
the Concierge's list. The Concierge connects this one first, and following
Notion stays on the toolkit's entry, since only Composio's triggers watch
Notion today.

Tests use fake credentials and provider replies. No real Notion consent or
workspace is used.
