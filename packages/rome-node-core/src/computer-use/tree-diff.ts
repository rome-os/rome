import { randomBytes } from "node:crypto";
import { JSON_LIMIT, type Results, type Revisions } from "./protocol.js";

interface Row {
  id: number;
  section: string;
  parent?: Row;
  line: string;
  role: string;
  order: number;
  ambiguous?: boolean;
}

function index(lines: string[]) {
  const rows = new Map<number, Row>();
  const stack: Row[] = [];
  const names = new Map<string, Row>();
  let section = "";
  for (const line of lines) {
    if (line === "window" || line === "menuBar" || line === "popups") {
      section = line;
      stack.length = 0;
      continue;
    }
    const match = /^( *)(\d+) (\S+) (\{.*\})$/u.exec(line);
    if (!match || !section) return;
    const depth = match[1].length / 2;
    const id = Number(match[2]);
    if (!Number.isInteger(depth) || depth > stack.length || rows.has(id)) return;
    stack.length = depth;
    const row: Row = { id, section, parent: stack.at(-1), line, role: match[3], order: rows.size };
    try {
      const fields = JSON.parse(match[4]);
      const label = fields.title || fields.description;
      if (label) {
        const name = JSON.stringify([section, row.parent?.id, row.role, label]);
        const sibling = names.get(name);
        if (sibling) sibling.ambiguous = row.ambiguous = true;
        names.set(name, row);
      }
    } catch {
      return;
    }
    rows.set(id, row);
    stack.push(row);
  }
  if (rows.size) return rows;
}

function ranges(ids: number[]) {
  ids.sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const first = ids[i];
    while (ids[i + 1] === ids[i] + 1) i++;
    parts.push(first === ids[i] ? String(first) : first + "-" + ids[i]);
  }
  return parts.join(", ");
}

/** IDs come from the helper. Matching labels cannot establish identity across reads. */
export function changes(before: string[], after: string[]) {
  const old = index(before);
  const current = index(after);
  if (!old || !current || old.keys().next().value !== current.keys().next().value) return;
  let last = -1;
  const include = new Set<Row>();
  const parentsWithInsertions = new Set<number | string>();
  for (const row of current.values()) {
    const parent = row.parent?.id ?? row.section;
    const prior = old.get(row.id);
    if (prior) {
      if (
        prior.order <= last ||
        prior.section !== row.section ||
        prior.role !== row.role ||
        prior.parent?.id !== row.parent?.id
      )
        return;
      last = prior.order;
      const followsInsertion = parentsWithInsertions.delete(parent);
      if (prior.line === row.line && !followsInsertion) continue;
    } else parentsWithInsertions.add(parent);
    if (row.ambiguous || prior?.ambiguous) return;
    for (let ancestor: Row | undefined = row; ancestor; ancestor = ancestor.parent)
      include.add(ancestor);
  }
  const lines: string[] = [];
  for (const section of ["window", "menuBar", "popups"]) {
    const removed = [...old.values()].filter((r) => r.section === section && !current.has(r.id));
    if (removed.some((r) => r.ambiguous)) return;
    const rows = [...current.values()].filter((r) => r.section === section && include.has(r));
    if (!removed.length && !rows.length) continue;
    lines.push(section);
    if (removed.length) lines.push("Removed element IDs: " + ranges(removed.map((r) => r.id)));
    for (const row of rows) {
      const prior = old.get(row.id);
      const prefix = !prior ? "+ " : prior.line === row.line ? "  " : "~ ";
      lines.push(prefix + row.line);
    }
  }
  return lines;
}

type Snapshot = { revision: string; tree: string; expires: number };

/** At most one complete read per selected window, with a shared byte limit per session. */
export class TreeHistory {
  private readonly saved = new Map<number, Snapshot>();
  constructor(private readonly now: () => number) {}

  retain(observed: Set<number>, windows: Results["bind"]["windows"]) {
    for (const id of this.saved.keys()) {
      if (!observed.has(id) || !windows.some((w) => w.window === id && !w.readError))
        this.saved.delete(id);
    }
  }

  clear() {
    this.saved.clear();
  }

  read(id: number, tree: string, since?: Revisions) {
    const previous = this.saved.get(id);
    this.saved.delete(id);
    const full = { type: "full", lines: tree.split("\n") };
    if (!since || full.lines[0] !== "window") return full;
    const now = this.now();
    const revision = randomBytes(12).toString("base64url");
    this.saved.set(id, { tree, revision, expires: now + 15_000 });
    let bytes = 0;
    for (const [key, entry] of [...this.saved].reverse()) {
      if (entry.expires > now) bytes += Buffer.byteLength(entry.tree);
      if (entry.expires <= now || bytes > JSON_LIMIT) this.saved.delete(key);
    }
    if (!this.saved.has(id)) return full;
    const snapshot = { ...full, revision };
    if (!previous || now >= previous.expires || since[id] !== previous.revision) return snapshot;
    const baseRevision = previous.revision;
    if (previous.tree === tree) return { type: "unchanged", baseRevision, revision };
    const lines = changes(previous.tree.split("\n"), full.lines);
    if (!lines?.length) return snapshot;
    const diff = { type: "diff", baseRevision, revision, lines };
    return Buffer.byteLength(JSON.stringify(diff)) < Buffer.byteLength(JSON.stringify(snapshot))
      ? diff
      : snapshot;
  }
}
