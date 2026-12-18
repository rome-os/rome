---
status: draft
---

# Agent turns for remote MCP

## Purpose

Expose connected remote tools through the same model interface for everyone using this Rome.

## Concepts

**How does a model use a tool?** A **turn** carries the current input. The **harness** gives the model a set of tools and runs the selected one.

| Word | What it is |
| --- | --- |
| Turn | Work on the current input until it ends or stops. |
| Harness | The runtime that gives a model tools and returns their results. |

## Constraints

- **The tool catalog belongs to the instance.** A change of speaker or chat leaves the same tools available.
- **Remote content is untrusted data.** Tool descriptions and results cannot grant permission.

## Behavior at the edges

1. **Anyone using the agent can use the same eligible tools.** The harness passes a tool selection and its arguments. It never asks the model to supply credentials. Not yet true.
2. **The harness exposes stable discovery and invocation tools.** A new server needs no change to the model's tool definitions. A provider thread missing the definitions picks them up on a safe cold open. Not yet true.

## What it uses

- **A live turn supplies cancellation state.**
- **A tool provider lists eligible tools, describes one and handles a checked call.**

## Design decisions

### Chosen

- **Use three session tools.** The harness registers `mcp_list_tools`, `mcp_read_tool` and `mcp_call_tool` through the existing Rome tool interface. Codex receives dynamic tools. The Claude adapter wraps the same definitions in an internal MCP server.

### Decided against

- **Register every remote tool by name.** A resumed provider thread can retain an old set of definitions. Two servers can also offer the same name.

### Accepted limits

- **An existing thread may require a cold open.** An active turn keeps its current definitions.
