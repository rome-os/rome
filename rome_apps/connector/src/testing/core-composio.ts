// A fake of core's `core:composio` action, the one way this app reaches
// Composio. Each op answers from `answers`; an answer that throws fails the
// action with its message, as core words its errors
// (`composio_not_connected: …`), and an op with no answer fails.

type Answer = (args: Record<string, unknown>) => unknown;

export function fakeCoreComposio(answers: Record<string, Answer>) {
  return async (name: string, args: Record<string, unknown>) => {
    if (name !== "core:composio") throw new Error(`unexpected action ${name}`);
    const answer = answers[String(args.op)];
    if (!answer) return { status: "error", error: `composio_failed: no answer for ${args.op}` };
    try {
      return { status: "ok", data: await answer(args) };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  };
}
