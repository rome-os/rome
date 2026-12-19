---
status: draft
---

# Tool call

## Purpose

A person runs one tool with chosen inputs and knows what happened.

## State

- A call records its tool name and the inputs submitted for it.
- A call is pending, completed, refused, or of unknown outcome.

## Actions

- **Run a tool.** Review the inputs and run the tool once. The call starts as pending until an outcome arrives.
- **Check the result.** Read the submitted inputs beside the outcome. If Rome cannot tell whether the tool ran, it marks the outcome as unknown and does not repeat the call.

## Story

Mei submits a call to create a note. The reply never arrives, so Rome marks the outcome as unknown. Mei checks her notes service before deciding whether to submit a new call.
