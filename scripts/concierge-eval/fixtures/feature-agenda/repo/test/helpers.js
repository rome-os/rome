import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.js";

/** A runner over a fresh agenda file. */
export function agenda() {
  const file = join(mkdtempSync(join(tmpdir(), "agenda-test-")), "agenda.json");
  return (...argv) => run(argv, { file });
}
