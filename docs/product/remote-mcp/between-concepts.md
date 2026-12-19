---
status: draft
---

# Between concepts

What the product must do when remote server connections and tool calls meet. Each requirement is one of three kinds:

- **Always**: this holds at every moment.
- **Never**: this does not happen at any moment.
- **Whenever**: each time the first thing happens, the second thing happens.

## 1. Always: share each connected server with everyone who can use the general Rome agent

Mei connects her notes server with OAuth. Lin is a member, and Tao writes from a trusted community chat. An app-only visitor cannot reach the general agent.

- **Always** use the authorization granted to this Rome for Mei, Lin, and Tao. Neither Lin nor Tao signs in to the server.
- **Always** explain before connecting that members and accounts in trusted communities can use the connection, even when Mei signs in with her personal OAuth account.
- **Never** display a late result after a disconnect. This rule wins over requirement 3.
- **Whenever** a disconnect happens while a sent call is still pending, report an unknown outcome so the person checks the service before sending another write.

## 2. Whenever: a server connects, make every advertised tool callable by the agent

Mei connects her notes server. Lin asks Rome to find a note and append a paragraph.

- **Always** explain before connecting that remote descriptions and outputs can steer writes under the shared authorization.
- **Whenever** the connection is ready, anyone using the general agent can invoke any advertised tool, including writes, with no extra approval.
- **Never** gate a tool on a server-supplied read-only hint. A read-only hint is descriptive only.

## 3. Always: keep a manual call's inputs and outcome together

Mei submits a tool call and switches tabs in Settings while the server updates its catalog.

- **Never** alter an existing submission when the form changes, and never submit an old form against a changed tool.
- **Always** show the submitted inputs beside the pending state or outcome when Mei returns during the same dashboard sign-in, subject to requirement 1.
- **Never** repeat a call automatically when its outcome is unknown.

## 4. Always: preserve connected servers across restart without replaying calls

Mei restarts Rome with one server connected and another disconnected.

- **Always** restore the connected server with its saved authorization. Keep its settings during a temporary outage and retry renewal. Ask for sign-in again only when authorization cannot be renewed.
- **Never** restore a disconnected server or replay a call interrupted by restart.
