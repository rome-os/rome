---
status: draft
---

# Between concepts

## P1. Only the enabled guardian can use a server

Mei signs in to Rome Cloud on a shared computer. Tao later signs in with another account.

- **Never** let Tao list, manage or use Mei's servers.
- **Never** show a late result after Mei disconnects or loses access. This takes priority over P3.

## P2. Connecting a server gives private chat immediate access to tools it marks read-only

Mei connects a server that marks search as read-only and leaves create unmarked.

- **Always** tell Mei before she connects that the server decides which tools it marks read-only. A server can label a tool incorrectly.
- **Whenever** the connection is ready, Mei can ask her private chat to search without a second approval.
- **Never** let a shared chat or background task borrow that access.
- **Always** require a manual action in Settings to run create or any other tool without a current read-only declaration.

## P3. A manual call keeps the inputs and outcome of that submission

Mei runs a tool and switches settings tabs while its list of available tools changes.

- **Never** send an old form against a changed tool.
- **Always** keep the pending call or its result visible when Mei returns during the same session, subject to P1.
- **Never** automatically repeat a call whose outcome is unknown.

## P4. Restarting Rome preserves connected servers

Mei restarts Rome with one server connected and another disconnected.

- **Always** restore the connected server with its valid authorization. If renewal fails, keep its settings and offer sign-in.
- **Never** restore a disconnected server or replay a call interrupted by restart.
