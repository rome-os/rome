---
status: draft
---

# Between concepts

Each requirement describes what holds at all times, what must never happen or what follows an action.

## P1. Always share a connected server with everyone using this Rome's agent

Mei connects her notes server with OAuth. Lin asks the agent to find a note in their shared chat.

- **Always** use the access granted to this Rome, whether Mei or Lin asks. Lin needs no separate sign-in or invitation to the server.
- **Always** explain before connecting that others can use the connection and send inputs to the server.
- **Never** show a late result after disconnect. This requirement takes priority over P3.

## P2. Whenever a server connects, make its tools marked read-only available to the agent

Mei connects a server that marks search as read-only and leaves create unmarked.

- **Always** explain that the server supplies the read-only label and can get it wrong.
- **Whenever** the connection is ready, anyone using the agent can ask it to search without another approval.
- **Always** require a manual action in Settings for tools without a current read-only declaration.

## P3. Always keep a manual call's inputs and outcome together

Mei submits a form and switches settings tabs while the server updates its tools.

- **Never** submit an old form against a changed tool.
- **Always** show the original inputs and the pending call or its result when Mei returns during the same session, subject to P1.
- **Never** automatically repeat a call whose outcome is unknown.

## P4. Always preserve connected servers across restart

Mei restarts Rome with one server connected and another disconnected.

- **Always** restore the connected server with its valid authorization. If renewal fails, keep the settings and offer sign-in.
- **Never** restore a disconnected server or replay a call interrupted by restart.
