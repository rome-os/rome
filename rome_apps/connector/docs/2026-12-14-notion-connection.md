# Rome-managed Notion

Notion runs only on the Notion connection held by core, as Gmail and Outlook
do. Nothing connects or calls Notion through Composio, and when Notion is not
connected the error says to connect Rome's own. A Notion account someone
connected through Composio before is listed in Settings with Disconnect only.
A Rome without `SHOW_NOTION_OAUTH` cannot connect Notion.

Rome receives no Notion events, and none are planned until something needs them
([research](https://github.com/rome-os/rome/issues/4005#issuecomment-7964745484)). At boot, a routine that
waited for one is paused and its owner told, and a `defer` that waited wakes
its chat with the reason. New ones are refused.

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

Core keeps the Notion credential, not a token file. Notion has
two tools, `notion:call` and `notion:write`, however many workspaces are
connected. A call names its account, such as `Acme (yu@acme.com)`, when more
than one is.
`call` allows only listed calls: search, pages, blocks, databases,
data sources, comments and users for reading, and creating pages, changing a
page's properties, appending or changing blocks, creating databases and
changing a database for editing. Views, file uploads and moving pages are not
offered. Moving a page
or block to the trash (a delete, or `archived` / `in_trash` in a change),
erasing a page's content and posting comments are refused there. They go
through `write`, which needs the guardian's approval of each exact
change on the approval card. Before it trashes a block or comments on a page,
the tool checks that the block's text or the page's title still matches what
the card showed.

A database change that names columns is compared with the current columns first.
Adding or renaming a column, or changing settings that keep every value, goes
through. Removing a column or one of its options, changing its type, or
changing a relation can lose values on every page, so it needs an approved
`change_columns` write. The card names the database and each column with its
type and change. The tool checks all of them, and that each option to remove
still exists, before it sends anything. Someone who edits the columns in Notion
between that check and the change is not noticed.

Replies in a discussion name the discussion by its id only.

Settings connects one Notion workspace at a time. A tool belongs to one
workspace, so its arguments never name one. `connector:connector_proxy` knows only
the service, and with two workspaces connected it refuses the call and names the
tools to use.

Tests use fake credentials and provider replies. No real Notion consent or
workspace is used.
