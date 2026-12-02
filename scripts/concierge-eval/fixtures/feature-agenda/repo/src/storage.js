import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** The agenda in `file`: { nextId, events }. A missing file is an empty agenda. */
export function load(file) {
  if (!existsSync(file)) return { nextId: 1, events: [] };
  const data = JSON.parse(readFileSync(file, "utf8"));
  return { nextId: data.nextId ?? 1, events: data.events ?? [] };
}

/** Writes the agenda whole, through a temporary file, so a crash never leaves half a file. */
export function save(file, agenda) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(agenda, null, 2)}\n`);
  renameSync(tmp, file);
}
