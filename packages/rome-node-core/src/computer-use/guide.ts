/**
 * How a caller works Window Control. `system.info` publishes the usage per action and the guide
 * on the `computer_use` capability, so `rome-node device describe` returns them, and
 * `rome-node help device run` prints the same text.
 */
export const COMPUTER_USE_USAGE = {
  "computer.windows": "{application?}. List windows, optionally filtered by application.",
  "computer.bind":
    "{window}. Open a session on a window by its numeric ID. Binding a bound window again returns its session.",
  "computer.unbind": "{session}. Close the session when you are done with its window.",
  "computer.observe":
    "{session, element?, screenshot?}. Read the Accessibility tree, optionally rooted at an element ref. " +
    "Act on the refs of the latest observe. " +
    "covering lists other apps' and macOS windows over the window, front to back, each with a tree. " +
    "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
  "computer.act":
    "{session, steps, observe?}. Run 1–32 steps in order. Each step has a type: click {element} or {x,y}, " +
    "set_value {element,value}, perform {element,action}, type_text {text}, key_press {key} (e.g. cmd+s), " +
    "scroll {direction,pages,element} or {direction,pages,x,y}, drag {x,y,toX,toY}. " +
    "Use perform only for an action listed on the observed element. " +
    "Set observe to true or {element?,screenshot?} to read the settled window. Screenshots require --output FILE. " +
    "When the window is occluded or an action outcome is unknown, observe before deciding what to do next.",
} as const;

export const COMPUTER_USE_GUIDE = `Run computer.windows and choose a window. Call computer.bind with its window ID, then computer.observe with the returned session ID. Binding a window again returns its session. Use element numbers from the latest tree.
Stopping a turn does not end its sessions, so a later turn can reuse a session ID from an earlier turn. Call computer.unbind with the session when done. Sessions also end after 3 minutes idle.
To see a screenshot, pass "screenshot":true to observe and add --output <file>.png to the command. Read the PNG from that file.
For example, with window 9, session s1 and element 3 from the tree (substitute the actual IDs):
  rome-node device run <device-id> computer.bind --args '{"window":9}'
  rome-node device run <device-id> computer.observe --args '{"session":"s1","screenshot":true}' --output window.png
  rome-node device run <device-id> computer.act --args '{"session":"s1","steps":[{"type":"click","element":3}],"observe":true}'
  rome-node device run <device-id> computer.unbind --args '{"session":"s1"}'
The act clicks element 3 and reads the window after it settles.
After each observe, read covering: the windows of other apps and of macOS that lie over the window, front to back, each with its own tree. Answer or close what covers the window before going on, with click or set_value on its element numbers. A click at a point inside the window that a covering window holds goes to that window. Keys go only to the window, and a dialog or alert over it refuses them with window_occluded. macOS ignores input to password fields, Keychain and authorization prompts, and a protected app's window has no tree and refuses input: ask the person to answer such a window.
Follow the refusal message and check details.code.
  interrupted  The helper exited or timed out during this call, and the turn goes on. The session is gone: decide whether to continue in chat or bind again. If input may have run, check the window before sending more.
  stale        Observe again for a current element or bind the window again.
  blocked      Choose an allowed window or ask the person to clear the obstruction named in details.occluder.
  unavailable  Follow the message and continue in chat.
After action_outcome_unknown, observe before deciding whether to send more input.
For needs_system_permission, name the permissions in error.details.missing. If guideOpened is false, ask the person to run rome-node computer-use setup on the Mac. Do not show a connect_service card or ask for an external computer_use connection.`;
