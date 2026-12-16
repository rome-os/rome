# Rome-managed Outlook

Outlook runs only on Rome's own connection, held by core: its Settings card is
named Outlook, while the connection kind stays `microsoft`. Composio's Outlook
toolkit was removed on 2026-12-07, so there is no fallback mailbox, and no
Outlook calendar, contacts or tools. New inbox mail is the one event: since
2026-12-15 the connector's `microsoft` watch source follows it through a Graph
subscription and Rome Cloud's Microsoft gateway (watch/adapters/microsoft). Only Graph mail paths reach
core; the proxy refuses the rest of Graph. The card shows under
`SHOW_MICROSOFT_OAUTH`, which hosted Romes turn on by default.

Rome Cloud brokers the connection through Rome's Microsoft app with
`offline_access`, `User.Read`, `Mail.Read` and `Mail.Send`. Sign-in with
Microsoft stays identity-only.

Core keeps the Microsoft credential inside its connection Actor, not a shared
token file. It allows only Graph GETs of the profile, messages and mail folders,
without attachments or MIME. Its separate send action requires guardian approval
for every exact message and uses the existing card, which shows From, To,
Subject and Body. The Actor checks that `/v1.0/me` still names the approved From
before it calls `sendMail`.

A send is always a new message. Graph's reply endpoints choose recipients from
the original message (`replyTo` or sender), and `createReply` needs
`Mail.ReadWrite`, so neither can promise that only the approved recipients
receive the mail. Threaded replies need live verification first.

Tests use fake credentials and provider replies. No real Microsoft consent or
mailbox is used.
