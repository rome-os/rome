// What the Concierge copies out of a task's answer for the guardian to use
// as it is, such as a draft, a command or a table, should arrive exact. This
// compares the blocks of a message with the blocks of the answer it tells and
// says which nearly match one but differ. The eval runs it on the answers and
// messages a run saved (docs/concierge-eval.md); Rome itself never checks.

/** How alike two blocks are, from 0 to 1, for a block to count as a copy that drifted. */
export const DRIFT_SIMILARITY = 0.8;
/** Blocks longer than this compare line by line, so a long block costs little. */
const CHAR_COMPARE_MAX = 2_000;

const FENCE = /^(```|~~~)/;

/**
 * The blocks of `text` meant to be used as they are: each fenced code block's
 * content, each run of quoted lines without its `>`, and each Markdown table.
 */
export function copyBlocks(text: string): string[] {
  const blocks: string[] = [];
  let fenced: string[] | null = null;
  let run = null as { kind: "quote" | "table"; lines: string[] } | null;
  const close = () => {
    if (run) blocks.push(run.lines.join("\n").trim());
    run = null;
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (fenced) {
      if (FENCE.test(trimmed)) {
        blocks.push(fenced.join("\n").trim());
        fenced = null;
      } else fenced.push(line);
      continue;
    }
    if (FENCE.test(trimmed)) {
      close();
      fenced = [];
      continue;
    }
    const kind = trimmed.startsWith(">") ? "quote" : trimmed.startsWith("|") ? "table" : null;
    if (kind !== run?.kind) close();
    if (!kind) continue;
    const content: string = kind === "quote" ? trimmed.replace(/^>\s?/, "") : trimmed;
    if (run) run.lines.push(content);
    else run = { kind, lines: [content] };
  }
  close();
  return blocks.filter((block) => block.length > 0);
}

/** A table row without its padding, so a table re-padded to other column widths stays the same. */
const tableRow = (line: string) =>
  line.trimStart().startsWith("|")
    ? line
        .trim()
        .replace(/\s*\|\s*/g, "|")
        .replace(/:?-{3,}:?/g, (rule) => rule.replace(/-+/, "---"))
    : line;

const normalize = (text: string) =>
  text
    .split("\n")
    .map((line) => tableRow(line.trimEnd()))
    .join("\n")
    .trim();

/** The length of the longest common subsequence of two sequences. */
function lcs<T>(a: readonly T[], b: readonly T[]): number {
  let previous = new Array<number>(b.length + 1).fill(0);
  for (const item of a) {
    const current = new Array<number>(b.length + 1).fill(0);
    for (let j = 0; j < b.length; j++) {
      current[j + 1] = item === b[j] ? previous[j] + 1 : Math.max(previous[j + 1], current[j]);
    }
    previous = current;
  }
  return previous[b.length];
}

/** How alike two blocks are, from 0 (nothing shared) to 1 (the same). */
export function similarity(a: string, b: string): number {
  const x = normalize(a);
  const y = normalize(b);
  if (x === y) return 1;
  const long = x.length > CHAR_COMPARE_MAX || y.length > CHAR_COMPARE_MAX;
  const xs = long ? x.split("\n") : Array.from(x);
  const ys = long ? y.split("\n") : Array.from(y);
  return xs.length + ys.length === 0 ? 1 : (2 * lcs(xs, ys)) / (xs.length + ys.length);
}

/**
 * Whether two blocks are close enough in length to be {@link DRIFT_SIMILARITY}
 * alike. Similarity is at most 2·shorter / (shorter + longer), so a pair
 * whose shorter block is under two thirds of the longer can never reach 0.8:
 * it is skipped before the quadratic comparison, which runs on the server's
 * main thread.
 */
export function canDrift(a: string, b: string): boolean {
  const [shorter, longer] = [a.length, b.length].sort((x, y) => x - y);
  if (longer === 0) return true;
  return (2 * shorter) / (shorter + longer) >= DRIFT_SIMILARITY;
}

export interface CopyCheck {
  /** Blocks of the message. */
  blocks: number;
  /** Blocks found in the answer exactly. */
  exact: number;
  /** Blocks that nearly match a block of the answer but differ, with how alike they are. */
  drifted: number[];
}

/** Compares the blocks of `said` with the answer `source` it tells. */
export function checkCopy(said: string, source: string): CopyCheck {
  const blocks = copyBlocks(said);
  const sourceBlocks = copyBlocks(source);
  const whole = normalize(source);
  let exact = 0;
  const drifted: number[] = [];
  for (const block of blocks) {
    const text = normalize(block);
    if (sourceBlocks.some((each) => normalize(each) === text) || whole.includes(text)) {
      exact += 1;
      continue;
    }
    const best = Math.max(
      0,
      ...sourceBlocks.filter((each) => canDrift(each, text)).map((each) => similarity(each, text)),
    );
    if (best >= DRIFT_SIMILARITY) drifted.push(Math.round(best * 1000) / 1000);
  }
  return { blocks: blocks.length, exact, drifted };
}
