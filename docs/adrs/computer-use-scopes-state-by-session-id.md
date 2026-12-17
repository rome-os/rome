# Computer Use scopes the agent's view by session ID

- **Status**: Accepted
- **Date**: 2026-12-16
- **Design**: [Computer Use](../design/computer-use.md#design-decisions)

## Context

Two agents use the same Mac. One reserves Notes and Finder. The other reserves Calendar. They can share a [Rome Node connection](../rome-node.md#javascript-clients-and-process-ownership). Listing every session on that connection would give the first agent the second agent's Calendar session.

Each [Computer Use session](computer-use-reserves-a-running-app.md) reserves one running app instance. An agent may need the window titles for that app but the accessibility tree for just one document. A **projection** is the part of the device state the API returns for the agent's chosen sessions and windows.

### How Codex Computer Use handles state

The macOS `unified-computer-use` plugin (26.1212.21740) documents separate calls for discovery, input and observation. Its REPL keeps app handles across calls.

| Task | Codex interface | What the agent sees |
| --- | --- | --- |
| Discover apps | `cua.getState()` or `cua.listApps()` | The first returns `apps`, `browsers` and optional `errors`. The second returns the app list. An app entry can include window summaries. |
| Select an app | `await cua.getApp(bundleId)` | The call returns an app handle. The REPL also displays the initial accessibility tree. On macOS it accepts an app name, path or bundle ID. |
| Act and read | `await app.click(42)` followed by `await app.getAXState()` | The click returns no state. Both statements can run in one REPL call. |
| Refresh the tree | `app.getAXState()` | The REPL can show only added, changed and removed elements. Pass `{disableDiffing: true}` for the full tree. |
| Inspect pixels | `app.getScreenshot()` or `app.getAXStateAndScreenshot()` | The agent can request a screenshot alone or alongside the tree. |

On December 16, 2026, both discovery calls returned app metadata on a test Mac. Neither listed windows, trees or session IDs. `getState()` also reported one inventory error. The interface makes window lists optional. An omitted list tells us nothing about how many windows an app has.

A local AppKit test showed how the REPL describes changes. After an edit, it printed `~ 3 button Save` for the newly enabled button and `+ 18 container` for a group with indented children. A click on a new child returned `Removed element IDs: 19-22` and `~ 3 button (disabled) Save`. Number 18 then described text. A forced full read gave that text a different number. These observations tell us what the agent saw. They establish neither a stable identity for each number nor how the model learned to use them.

The plugin exposes no window subscription in this interface. [OpenAI describes parallel agents on a Mac](https://openai.com/index/codex-for-almost-everything/) without specifying how Codex separates their app handles. The [Responses API computer tool](https://developers.openai.com/api/docs/guides/tools-computer-use) has a separate action and screenshot protocol.

## Decision

Return only the newly bound session or the session the caller names. Keep device discovery separate so it never discloses another session's ID, window selections or trees. Treat each session as one continuous interaction. Track the last complete tree and a numeric revision separately for each selected window.

## Alternatives

- **Group by connection.** Several agents can share one daemon and one connection. A connection identifies no particular agent.
- **Infer a session from the connection and window ID.** A second agent on that connection can learn the window ID from discovery. A read would give it the first agent's tree and session ID even after bind refused the app.
- **Verify the originating chat on every call.** A shell with Core's credentials can name any chat. The Mac cannot verify that claim. [Local programs can also use the Mac app's grants directly](computer-use-runs-inside-the-mac-app.md#consequences).
- **Read every tree after every action.** A click in Notes would also read Finder and repeat its contents in the agent's input. Codex shows how to combine input and a targeted read in one round trip.
- **Send the caller's revision with each request.** The host could reliably return full lines on a mismatch. A batch refresh would need one revision per window. Making the field optional leaves calls that omit it exposed to the same gaps, unless they always return full lines. We prefer short requests and automatic diffs during one continuous interaction. The caller still has to remember the revision alongside each tree it uses.
- **Push every window change to the agent.** This needs an event channel and a way to route events to an active turn. Returning state with each call lets the agent discover a new window without a subscription.

## Consequences

The [device API](../rome-node.md#screen-control-on-macos) returns `apps` with one entry on bind, observe, refresh and act. Unbind returns an empty list. A caller can combine its Notes and Finder results locally. Calendar can appear in discovery with its window titles. Neither the session ID nor the selection appears there.

This separation prevents accidental sharing through the API. Anyone who receives a valid session ID can use or release that session. A session ID proves nothing about the caller's identity. The [limits on local access](../design/computer-use.md#accepted-limits) still apply.

### Selection and fresh reads

Suppose the agent selects documents A and B. Both say “Draft”. It clicks Save in A. The helper reads A again and sees “Saved”. It has not checked B. Repeating “Draft” for B as a current value would mislead the agent.

Both entries keep `observed: true`. Only A has `axTree`. A new document C appears with `observed: false`. A refresh of C returns its tree without changing the selection. The agent can distinguish the selection, a successful read, a truncated tree and a failed read. There is no background subscription.

The caller can replace the selection with `computer.observe({session, windows: [A, C]})`. The host reads only C. It rejects an unavailable addition before changing the selection. A per-window read failure leaves that window selected for a retry. Repeating the same selection reads no trees. Requiring the array keeps a legacy one-time observe call from clearing the selection.

A call to `computer.refresh({session})` reads A and C together when both are listed. An empty selection still returns the window list. A partial list cannot prove closure, so the host keeps the selection until the caller changes it or the session ends.

Skipping the read of B saves work on the Mac. Omitting B's tree saves tokens. Neither extends the [15-second lifetime of element numbers](../design/computer-use.md#constraints).

### Changes since a read

The Codex REPL remembers the last read. A Rome CLI process may exit after one command, but the session on the Mac survives. The host compares each new read with that window's last complete tree automatically. The first revision is 1. A change advances it by one. A fresh read of the same tree keeps it, even with `full: true`. A summary neither reads nor advances the tree.

A caller with revision 2 can use a diff at 3 or an unchanged reply at 2. A diff at 4 or an unchanged reply at 3 reveals a missed update. The host cannot tell which replies the caller received. If the caller misses the gap, it may act on an old button label. Checking the reply to an action cannot prevent that action.

Sharing a session also shares its history. After a gap, handoff, loss of context or uncertain action, call `computer.refresh` with `full: true` before sending more input. A full reply replaces the caller's view regardless of its revision.

The host compares one tree per selected window for up to 15 seconds and retains at most 256 KiB of tree text per session. Expiration, eviction, deselection, a missing window, read errors and partial reads discard the affected baseline. An interrupted action can invalidate the entire session's history. Counters survive until the session ends. Once the baseline is lost, the next complete read starts a new revision with full lines. The helper uses `truncated` for both shortened text and omitted nodes. Neither can establish a baseline.

The [device reply](../rome-node.md#screen-control-on-macos) uses the observed Codex markers for changes (`~`) and additions (`+`). Rome reserves two columns before each element's indentation for the marker and a space. Context lines leave both columns blank so siblings line up. Each surface lists removed IDs by range. After a run of additions the diff includes the next sibling, if any, so the agent can tell an insertion from an append. Moves, reordering, ambiguous sibling edits and diffs at least as large as full output fall back to full lines.
