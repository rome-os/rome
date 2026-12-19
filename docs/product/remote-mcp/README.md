---
status: draft
---

# Remote MCP

## Purpose

People using the same Rome ask its agent to use tools from a connected remote Model Context Protocol (MCP) server.

## Story

Mei connects a trusted notes server and signs in. Lin asks the agent in their shared chat to find the week's meeting notes. The agent searches with the access Mei gave this Rome. After a restart, Lin searches again without signing in.

## Core

A [connection](../connections/connection.md) holds access to the server. A [tool call](tool-call.md) runs one tool with chosen inputs and tracks its outcome.

## Between concepts

[Between concepts](between-concepts.md) states four product requirements.

- Everyone who can use the general Rome agent shares the connection.
- Connecting makes every advertised tool callable, including writes.
- A manual call keeps its submitted inputs and outcome together.
- A restart preserves connected servers and never replays a call.
