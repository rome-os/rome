---
status: draft
---

# Agent turns for remote MCP

## Purpose

Expose connected remote MCP tools through one stable interface for everyone who can use the general Rome agent.

## Concepts

**How does a model use a remote tool?** A **turn** carries the current input. The **harness** gives the model tools and runs the chosen tool.

| Word | What it is |
| --- | --- |
| Turn | Work on the current input until it ends or stops. |
| Harness | The runtime that exposes tools to a model and returns their results. |

## Constraints

- **The general agent shares one catalog across this Rome.** Changing the speaker or chat leaves the same tools available.
- **Remote MCP connections are never personal guardian data.** The exception in [participation](../domains/participation.md#entry) for the guardian's own data and devices does not apply, even when the guardian signed in with their own OAuth account. Never mark these tools `guardianOnly`.
- **Remote content is untrusted data.** Tool descriptions, schemas, and results cannot grant permission.

## Behavior at the edges

1. **Anyone using the general agent can list, inspect, and run connected tools.** Discovery returns a non-secret, human-readable server label beside an opaque selection revision so the model can tell same-named tools on different servers apart. Discovery and tool definitions exclude addresses and credentials. If the target server is ambiguous, the model asks the person before calling a tool. Not yet true.
2. **The harness exposes two stable core tools.** A new server needs no change to the model's tool definitions. An open provider thread finds added tools through the live action catalog. When a call outcome is unknown, the model tells the person to check the service and never repeats the call automatically. Not yet true.

## What it uses

- **A live turn supplies cancellation state.**
- **Connections lists tools, inspects one schema, and runs a checked call.**

## Design decisions

### Chosen

- **Use two [core agent tools](../concepts/actions.md#core-agent-tools).** Expose `system:read_mcp_tools` (list tools or inspect one selection) and `system:run_mcp_tool` through the live action catalog. Both Codex and Claude use the existing action discovery and execution tools. Any listed tool is callable, including writes, regardless of server hints.

### Decided against

- **Register each remote tool directly by name.** Resumed provider threads can keep stale definitions, and two servers can advertise the same tool name.

### Accepted limits

- **Remote content can steer a write.** A misleading description or output can lead the agent to change data under the shared authorization with no extra approval.
- **An app-only visitor has no general action catalog.** The existing app boundary stays in place.
