---
status: draft
---

# Remote MCP

## Purpose

People using the same Rome can ask its agent to use tools from a connected remote Model Context Protocol (MCP) server.

## Story

Mei connects a trusted notes server and signs in. Lin asks the agent in their shared chat to find the week's meeting notes. The agent searches with the access Mei gave this Rome. After a restart they can search again.

## Core

A [connection](../connections/connection.md) gives Rome access to the service. A [tool call](tool-call.md) lets someone use one of its tools and see the outcome.

## Between concepts

[Between concepts](between-concepts.md) covers four requirements.

- Everyone using the general Rome agent shares the connection.
- Connecting makes all advertised tools available immediately, including writes.
- A manual call keeps its submitted inputs and outcome together.
- A restart preserves connections and never repeats a call.
