---
status: draft
---

# Remote server

## Purpose

A person gives Rome access to a trusted service and can withdraw that access.

## State

- A server has a name and a remote address.
- A server is ready, waiting for authorization or unavailable.
- Rome remembers how the person authorized access.

## Actions

- **Connect a server.** Give it a name and enter its address. Sign in with OAuth, supply a bearer token or choose a server that needs no credentials.
- **Reconnect.** If authorization has expired and Rome cannot renew it, sign in again using the saved settings.
- **Disconnect.** Rome removes the saved settings and the access it holds for that server.

## Story

Mei adds her notes server and signs in. Months later the service expires her access, so she signs in again without retyping the address. When she stops using the service, she disconnects it.
