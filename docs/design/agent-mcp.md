---
status: draft
---

# Agent turns for remote MCP

## Purpose

Expose connected remote tools through the same model interface for everyone using the general Rome agent.

## Concepts

**How does a model use a tool?** A **turn** carries the current input. The **harness** gives the model a set of tools and runs the selected one.

| Word | What it is |
| --- | --- |
| Turn | Work on the current input until it ends or stops. |
| Harness | The runtime that gives a model tools and returns their results. |

## Constraints

- **The general agent shares one catalog across the instance.** A change of speaker or chat leaves the same tools available.
- **Remote content is untrusted data.** Tool descriptions and results cannot grant permission.

## Behavior at the edges

1. **Anyone using the general agent can use all connected tools.** The harness passes a tool selection and its arguments. Only opaque references identify servers. Discovery and model definitions exclude signed addresses and credentials. Not yet true.
2. **The harness exposes stable discovery and invocation tools.** A new server needs no change to the model's tool definitions. An open provider thread discovers additions through the live action catalog. When the outcome is unknown, tell the person to verify it on the service. Never repeat the call automatically. Not yet true.

## What it uses

- **A live turn supplies cancellation state.**
- **A tool provider lists tools, describes one and handles a checked call.**

## Design decisions

### Chosen

- **Use two [core agent tools](../concepts/actions.md#core-agent-tools).** The harness exposes `system:read_mcp_tools` (list all or inspect a selection) and `system:run_mcp_tool` through the live action catalog. Both Codex and Claude use the existing action discovery and execution tools. A call can write, regardless of the server's hints.

### Decided against

- **Register every remote tool by name.** A resumed provider thread can retain an old set of definitions. Two servers can also offer the same name.

### Accepted limits

- **Remote content can steer a write.** A misleading description or result can lead the agent to change data using shared credentials without separate approval. Treat remote text as data.

- **An app-only visitor has no general action catalog.** The existing app boundary stays in place.
