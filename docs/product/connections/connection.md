---
status: draft
---

# Connection

## State

- Rome offers kinds of connection, and each kind has a name.
- A connection is of one kind and reaches one account on an outside service.
- A connection is working, needs setup, or broken.
- A connection that needs setup names each setting on the service that stops it, and where that setting is changed.
- A broken connection says why it is broken.
- A kind may be deprecated.

## Actions

- **Connect an account.** A person picks a kind that is not deprecated and gives Rome access to one account. Afterwards a connection to that account exists, and it is working or needs setup. When Rome already reaches that account, the connect is refused.
- **Fix a setting on the service.** A connection that needs setup lists the settings that stop it, such as LINE's webhook being off. A person changes them on the service, and the connection is then working.
- **Reconnect.** When a connection is broken, a person gives Rome access to the account again, and the connection is then no longer broken. When the access is to a different account, the earlier connection ends, the new account gets a connection of its own, and Rome says that this happened.
- **Disconnect.** Done at any time. Afterwards the connection is gone and Rome holds no access to that account.
