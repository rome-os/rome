/** The object an action's tool_result carries, whether it arrived structured
 * or JSON-serialized through the Rome tools, or null for any other output. */
export function toolOutputObject(output: unknown): Record<string, unknown> | null {
  let value: unknown = output;
  // A Rome tool_result surfaces as `[{ type: "text", text: "<json>" }]`
  // (or `{ content: [...] }`); unwrap to the JSON text the action returned.
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const content = (value as { content?: unknown }).content;
    if (Array.isArray(content)) value = content;
  }
  if (Array.isArray(value)) {
    const textBlock = value.find(
      (b): b is { type: "text"; text: string } =>
        !!b &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    );
    value = textBlock?.text;
  }
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  return o;
}
