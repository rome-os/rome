// What the Concierge's tools say about a task depth, kept apart from the
// tools so the depth eval (scripts/task-depth/pick.ts) shows the model the
// same words. The rules for picking one live in agents/concierge.yaml.
// docs/domains/agents.md#task-depth

/** `chat_start`'s `depth`: what each depth runs, and where its rules are. */
export const TASK_DEPTH_DESCRIPTION =
  "How much the task gets, on the provider the chat runs on: quick runs its medium-tier model at medium reasoning effort, standard its best model at medium, deep its best model at high. " +
  "Pick it by the depth rules in your instructions: by what the result needs, not by how much work it is. " +
  "Defaults to standard. Required with schedule, since every run uses it, unless you pass both model and effort.";

/** `chat_send`'s and `chat_update`'s `depth`. */
export const TASK_DEPTH_MOVE_DESCRIPTION =
  "Moves the task to this depth from its next turn; when to is in your instructions. A depth only goes up: pass a lower one only when the guardian asks. Leave it out to keep the depth it runs at.";
