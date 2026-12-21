// The lines that credit Rome OS in the commits and pull requests the agent
// makes, whichever model runs it. The Claude Agent SDK appends them through its
// `attribution` setting; Codex has no such setting, so its provider asks the
// model for them in the thread's instructions.

export const ROME_ATTRIBUTION = {
  commit: "Co-Authored-By: Rome OS <noreply@romeos.cc>",
  pr: "🤖 Generated with [Rome OS](https://github.com/rome-os/rome)",
} as const;
