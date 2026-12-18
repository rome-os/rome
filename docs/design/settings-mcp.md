---
status: draft
---

# Remote MCP in Settings

## Purpose

Let anyone who can use Settings configure a trusted server and follow the outcome of a manual request.

## Concepts

**What did the person run?** A **form** describes the tool as selected. A **submission** records the inputs at the moment the person ran it.

| Word | What it is |
| --- | --- |
| Form | The editable inputs for one version of a tool. |
| Submission | The original server, tool, arguments and eventual outcome of one manual request. |

## Constraints

- **A change to the form cannot change a submission.**
- **A result belongs to the original submission even in a shared connection.**

## Behavior at the edges

1. **Show the server address, authentication options and effect of connecting before submission.** Explain that every general agent user can read and write through this connection. Warn that remote descriptions and results can prompt writes without further approval. Show whether to authorize, reconnect or disconnect. Not yet true.
2. **Keep a pending submission and its outcome across settings tabs.** A catalog update cannot enable duplicate submission. If the outcome is unknown, ask the person to check the service before trying again. Suppress late results after disconnect or a change of dashboard account. Not yet true.

## What it uses

- **The dashboard supplies the current settings session.**
- **A server list supplies status and tool schemas.** A submission returns an outcome for the original inputs.

## Design decisions

### Chosen

- **Keep the submission separate from its editable form.** A refreshed catalog may remove the original form during a call.

### Decided against

- **Only keep the result inside the expanded tool.** Collapsing the form loses the result and can invite a duplicate write.

### Accepted limits

- **Submission history ends when the original dashboard sign-in ends or changes.** Reopening Rome does not repeat pending work.
