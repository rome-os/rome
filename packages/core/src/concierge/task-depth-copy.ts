// The rules for picking a task depth, kept apart from the Concierge's tools
// so the depth eval (scripts/task-depth/pick.ts) shows the model the same
// words. docs/domains/agents.md#task-depth

/** `chat_start`'s `depth`: what each depth runs, and how to pick one. */
export const TASK_DEPTH_DESCRIPTION =
  "How much the task gets on its provider: quick runs its medium-tier model at medium effort, standard its best model at medium, deep its best model at high. " +
  "Pick it by what the result needs, not by how much work it is. " +
  "quick: one mechanical step whose result needs no judgment, such as a lookup, summarising a given page or file, checking a status, sending, posting or moving what is given, or filing an issue from a settled conclusion; never where a misreading would cost much, as in legal, immigration, tax, money or deadline matters. " +
  "deep: work that needs hard reasoning, such as a cause an earlier attempt in any task missed, an intermittent, timing or state bug, a failure with no error, security or data-loss reasoning, or an open design trade-off; or when the guardian asks for depth or a redo. " +
  "Size is not depth: a large change to a clear spec, an ordinary bug whose symptom shows where to look, or a long production is standard. " +
  "Everything else is standard, the default. " +
  "Required with schedule unless you pass both model and effort. A scheduled run that reads data and reports on it, advice and careful steps included, is quick, however long its brief, unless a misreading would cost much.";
