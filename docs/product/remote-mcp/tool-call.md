---
status: draft
---

# Tool call

## Purpose

A person runs a tool with chosen inputs and knows what happened.

## State

- Each call has a tool name and the inputs submitted for that call.
- A call is pending, completed, refused or of unknown outcome.

## Actions

- **Run a tool.** Review its inputs and run it once.
- **Check the result.** See what was submitted and the outcome when it arrives. If Rome lost the reply and cannot tell whether the action happened, it says so and does not repeat it.

## Story

Mei submits a new note. The reply never arrives, so Rome tells her the outcome is unknown. She checks her notes before deciding whether to try again.
