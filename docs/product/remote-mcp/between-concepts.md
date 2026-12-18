---
status: draft
---

# Between concepts

Each requirement describes what holds at all times, what must never happen or what follows an action.

## P1. Always share a connected server with everyone using the general Rome agent

Mei connects her notes server with OAuth. People who can only use a shared app have no access to the general agent. Lin asks the agent to find a note in their shared chat.

- **Always** use the access granted to this Rome, whether Mei or Lin asks. Lin needs no separate sign-in or invitation to the server.
- **Always** explain before connecting that others can use the connection and send inputs to the server.
- **Never** show a late result after disconnect. This requirement takes priority over P3.

## P2. Whenever a server connects, make all its tools available to the agent

Mei connects her notes server. Lin asks Rome to find a note and add a paragraph.

- **Always** explain before connection that other people can read and change data using this shared authorization.
- **Whenever** the connection is ready, anyone using the general agent can ask it to search or write without another approval.
- **Never** require a read-only declaration or a separate manual submission to use a tool through the agent.

## P3. Always keep a manual call's inputs and outcome together

Mei submits a form and switches settings tabs while the server updates its tools.

- **Never** submit an old form against a changed tool.
- **Always** show the original inputs and the pending call or its result when Mei returns during the same session, subject to P1.
- **Never** automatically repeat a call whose outcome is unknown.

## P4. Always preserve connected servers across restart

Mei restarts Rome with one server connected and another disconnected.

- **Always** restore the connected server with its valid authorization. Keep the settings during a temporary outage and retry renewal. Offer sign-in only when authorization can no longer be renewed.
- **Never** restore a disconnected server or replay a call interrupted by restart.
