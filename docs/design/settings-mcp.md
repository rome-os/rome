---
status: draft
---

# Remote MCP in Settings

## Purpose

Let anyone who can use Settings connect a trusted remote MCP server and follow each manual call to its outcome.

## Concepts

**What did the person run?** A **form** holds the editable inputs for one tool version. A **submission** records the inputs frozen when the person ran that tool.

| Word | What it is |
| --- | --- |
| Form | Editable inputs for one discovered tool revision. |
| Submission | The original server, tool, frozen arguments, and eventual outcome of one manual call. |

## Constraints

- **A form edit never changes a submission.**
- **A result belongs only to its original submission.**

## Behavior at the edges

1. **Explain shared access and risk before connecting.** Show the server address, authentication options, and status actions (authorize, reconnect, disconnect). State plainly that members and every account in a trusted community can read and write through the connection, even when authorized with the guardian's own OAuth sign-in. Warn that remote descriptions and outputs can steer writes with no extra approval. Not yet true.
2. **Keep pending calls and outcomes across Settings tabs.** A catalog update cannot alter a submission or enable a duplicate send. If a disconnect happens, refuse calls not yet sent, drop late replies, and show an unknown outcome (check the service) for any submission already sent so the person does not repeat a write blindly after reconnecting. Suppress late results after the dashboard sign-in changes. Not yet true.

## What it uses

- **The dashboard supplies the active Settings sign-in.**
- **Connections supplies server status, tool schemas, and submission outcomes.**

## Design decisions

### Chosen

- **Separate each submission from its editable form.** A catalog refresh can remove or change the form while a call is in flight.

### Decided against

- **Store the result only inside the expanded tool form.** Collapsing the form hides the outcome and invites duplicate writes.

### Accepted limits

- **Submission history ends when the dashboard sign-in ends or changes.** Restarting Rome never replays pending calls.
