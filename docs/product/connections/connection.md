---
status: draft
---

# Connection

## Purpose

A person lets Rome reach an outside account or remote server, and knows whether Rome can use it and what to do when it cannot.

## State

- Rome offers kinds of connection, and each kind has a name.
- A connection is of one kind and reaches one account or one remote server. A remote server may accept requests without an account.
- A connection is working, needs setup, or broken.
- A connection that needs setup names each setting on the service that stops it, and where that setting is changed.
- A broken connection says why it is broken.
- An account-backed kind takes one account or several. A remote server works with or without an account.
- A kind may be deprecated.
- A connection of a deprecated kind keeps working until it is disconnected.

## Actions

- **Connect an account.** A person picks a kind that is not deprecated and gives Rome access to one account. Afterwards a connection to that account exists, and it is working or needs setup. The connect is refused when Rome already reaches that account, and a kind that takes one account offers no connect while it has one.
- **Connect a remote server.** A person gives the server a name and address. The person signs in with OAuth, supplies a bearer token, or chooses explicit anonymous access.
- **Fix a setting on the service.** A connection that needs setup lists the settings that stop it, such as LINE's webhook being off. A person changes them on the service, and the connection is then working.
- **Reconnect.** When a connection is broken, a person gives Rome access to the account again, and the connection is then working or needs setup. When the access is to a different account, the earlier connection ends, the new account gets a connection of its own, and Rome says that this happened.
- **Disconnect.** Done at any time. Afterwards the connection is gone and Rome deletes the saved settings and credentials for it.

## Story

Mei connects her company's Slack workspace, and the connection is working. Months later an admin removes Rome's app from the workspace, so the connection is broken and says why. Mei reconnects, and it is working again. When the company leaves Slack, Mei disconnects, and Rome holds no access to the workspace.
