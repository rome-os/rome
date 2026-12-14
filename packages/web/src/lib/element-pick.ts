import { fenceBodyLines } from "./picture-set";

/**
 * The fields of an ```element_pick fence that the chat shows, in the order the
 * sender writes them. `source` is left out: it tells the model the values are
 * data, and says nothing to the person reading.
 */
export const ELEMENT_PICK_FIELDS = [
  "app",
  "window",
  "page",
  "url",
  "element",
  "label",
  "value",
  "text",
  "selected_text",
  "area",
] as const;

export type ElementPickField = (typeof ELEMENT_PICK_FIELDS)[number];

/** The fields of one picked element, in fence order, with empty ones left out. */
export type ElementPick = { key: ElementPickField; value: string }[];

// Every line is `key: "value"`, the value a JSON string.
const FIELD_LINE = /^([a-z_]+):\s*(".*")\s*$/;

const SHOWN = new Set<string>(ELEMENT_PICK_FIELDS);

function jsonString(raw: string): string | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * The element in the body of an ```element_pick fence, or null when the body
 * does not read as one (the fence then stays a code block): a line that is not
 * a `key: "value"` field, or no app, element, label or area to name it by. A
 * key the chat does not know is skipped, and so is a repeat of one already read.
 *
 * While the fence is still open (`complete` false), the last line may be half
 * written, so it is left out until its newline arrives.
 */
export function parseElementPick(
  body: string,
  { complete = true }: { complete?: boolean } = {},
): ElementPick | null {
  const lines = fenceBodyLines(body);
  if (!complete) lines.pop();
  const read = new Map<ElementPickField, string>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = FIELD_LINE.exec(line);
    if (!match) return null;
    const value = jsonString(match[2] ?? "");
    if (value === null) return null;
    const key = match[1] ?? "";
    if (!SHOWN.has(key)) continue;
    const field = key as ElementPickField;
    if (read.has(field) || !value.trim()) continue;
    read.set(field, value.trim());
  }
  if (!["app", "element", "label", "area"].some((key) => read.has(key as ElementPickField))) {
    return null;
  }
  return ELEMENT_PICK_FIELDS.flatMap((key) => {
    const value = read.get(key);
    return value === undefined ? [] : [{ key, value }];
  });
}
