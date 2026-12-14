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

/** The value of `key` in `pick`, if it has one. */
export function pickField(pick: ElementPick, key: ElementPickField): string | undefined {
  return pick.find((entry) => entry.key === key)?.value;
}

const collapse = (value: string) => value.replace(/\s+/g, " ").trim();

/**
 * The words that name a pick: its selected text, else the first line of its
 * text, else its label. A label is what the app tells Accessibility, and for a
 * post or a card it strings every line together, so the words on screen come
 * first. Null for an element with none of them, such as an area.
 */
export function pickWords(pick: ElementPick): string | null {
  const firstLine = pickField(pick, "text")
    ?.split("\n")
    .find((line) => line.trim());
  return pickField(pick, "selected_text") ?? firstLine?.trim() ?? pickField(pick, "label") ?? null;
}

/** Where the pick was made: its app, and the site for a web page. */
export function pickSource(pick: ElementPick): string {
  let site: string | undefined;
  const url = pickField(pick, "url");
  if (url) {
    try {
      site = new URL(url).host.replace(/^www\./, "") || undefined;
    } catch {
      site = undefined;
    }
  }
  return [pickField(pick, "app"), site].filter(Boolean).join(" · ");
}

/**
 * The fields a reader opens. The element's kind is left out: it names how the
 * app built the element, not what the user pointed at. When the label and the
 * text say the same, one holding the other, only the longer one stays.
 */
export function shownPickFields(pick: ElementPick): ElementPick {
  const label = pickField(pick, "label");
  const text = pickField(pick, "text");
  let dropped: ElementPickField | null = null;
  if (label !== undefined && text !== undefined) {
    const [a, b] = [collapse(label), collapse(text)];
    if (b.includes(a)) dropped = "label";
    else if (a.includes(b)) dropped = "text";
  }
  return pick.filter(({ key }) => key !== "element" && key !== dropped);
}

const PICK_FENCE_OPEN = /^\s{0,3}```element_pick\s*$/;
const FENCE_CLOSE = /^\s{0,3}```\s*$/;

/**
 * The ```element_pick fences in a message the user sent, taken out of its
 * text. A fence that does not read as a pick, or is never closed, stays in
 * the text, where it shows as a code block.
 */
export function takeElementPicks(text: string): { text: string; picks: ElementPick[] } {
  const lines = text.split("\n");
  const kept: string[] = [];
  const picks: ElementPick[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (PICK_FENCE_OPEN.test(line)) {
      const end = lines.findIndex((next, at) => at > index && FENCE_CLOSE.test(next));
      const pick = end === -1 ? null : parseElementPick(lines.slice(index + 1, end).join("\n"));
      if (pick) {
        picks.push(pick);
        index = end;
        continue;
      }
    }
    kept.push(line);
  }
  return picks.length > 0 ? { text: kept.join("\n").trim(), picks } : { text, picks };
}
