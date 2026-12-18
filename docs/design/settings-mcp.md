---
status: draft
---

# Remote MCP in Settings

## Purpose

Let a guardian configure a trusted server and follow the outcome of a manual request.

## Concepts

**What did the guardian run?** A **form** describes the tool as selected. A **submission** records the inputs at the moment the guardian ran it.

| Word | What it is |
| --- | --- |
| Form | The editable inputs for one version of a tool. |
| Submission | The original server, tool, arguments and eventual outcome of one manual request. |

## Constraints

- **A change to the form cannot change a submission.**
- **A different account cannot see an earlier submission.**

## Behavior at the edges

1. **Show the server address, authentication options and effect of connecting before submission.** Explain that the server supplies the read-only label. Show whether to authorize, reconnect or disconnect. Not yet true.
2. **Keep a pending submission and its outcome across settings tabs.** A catalog update cannot enable duplicate submission. If the outcome is unknown, say that the operation may have happened. Suppress late results after disconnect or lost access. Not yet true.

## What it uses

- **A current access decision determines visibility.**
- **A server list supplies status and tool schemas.** A submission returns an outcome for the original inputs.

## Design decisions

### Chosen

- **Keep the submission separate from its editable form.** A refreshed catalog may remove the original form during a call.

### Decided against

- **Only keep the result inside the expanded tool.** Collapsing the form loses the result and can invite a duplicate write.

### Accepted limits

- **Submission history ends with the browser session.** Reopening Rome does not repeat pending work.
