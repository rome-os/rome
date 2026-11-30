#!/usr/bin/env tsx
/**
 * Lists the gaps in the docs skeleton: the short set of docs that states what
 * Rome should be, which the code cannot state.
 *
 * The skeleton is the purpose, the "never" list, how concepts work together,
 * and the list of components with one doc for each. The list covers every
 * folder of code: a folder belongs to a component, sits inside such a folder,
 * or is named under "Not components". A component doc holds six sections, and
 * the `AGENTS.md` of each folder the component covers links to the doc.
 *
 * Every gap is either listed in `docs-skeleton-gaps.ts` or fails the check, and
 * a listed gap that is closed fails too, so the list only shrinks.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_GAPS } from "./docs-skeleton-gaps.js";

const DESIGN = "docs/design";
const COMPONENTS = `${DESIGN}/components.md`;
const COMPONENT_DOCS = `${DESIGN}/components`;
const WHOLE_PRODUCT = [`${DESIGN}/purpose.md`, `${DESIGN}/never.md`, `${DESIGN}/together.md`];
const BEHAVIOR = "Behavior at the edges";
const DECISIONS = "Design decisions";
/** The sections of a component doc, in the order they stand in it. */
const SECTIONS = ["Purpose", "Concepts", "Constraints", BEHAVIOR, "What it uses", DECISIONS];
/** The sections whose content is a list of items, each with a lead in bold. */
const ITEM_SECTIONS = ["Constraints", BEHAVIOR, "What it uses", DECISIONS];
const DECISION_KINDS = ["Chosen", "Decided against", "Accepted limits"];
/** Every folder directly under one of these belongs to a component, sits inside such a folder, or is named under "Not components". */
const CODE_ROOTS = ["packages", "packages/core", "packages/core/src"];
const NOT_COMPONENTS = /^#{1,6}\s+Not components\s*$/;

function read(root: string, file: string): string | null {
  const full = path.join(root, file);
  return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : null;
}

/**
 * The lines of a doc that a reader sees as prose. A fenced code block is an
 * example that may hold a label or a link, and an HTML comment is a note to
 * the writer, so neither counts. The two are tracked together: a fence inside
 * a comment opens no block, and `<!--` inside a block or inline code opens no
 * comment. A block closes on a fence of the same character that is at least as
 * long as the one that opened it.
 */
function proseLines(text: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (const line of text.split(/\r?\n/)) {
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      continue;
    }
    const opens = inComment ? undefined : /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (opens) {
      fence = opens;
      continue;
    }
    let shown = "";
    let at = 0;
    while (at < line.length) {
      if (inComment) {
        const close = line.indexOf("-->", at);
        if (close === -1) break;
        inComment = false;
        at = close + 3;
        continue;
      }
      const open = line.indexOf("<!--", at);
      if (open === -1) {
        shown += line.slice(at);
        break;
      }
      shown += line.slice(at, open);
      at = open + 4;
      if ((shown.split("`").length - 1) % 2 === 1) shown += "<!--";
      else inComment = true;
    }
    lines.push(shown);
  }
  return lines;
}

/** Each `##` section of a doc with its lines, in the order of the doc. */
function sectionsOf(text: string): { name: string; lines: string[] }[] {
  const sections: { name: string; lines: string[] }[] = [];
  for (const line of proseLines(text)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) sections.push({ name: heading[1], lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections;
}

/**
 * The repo-relative files a doc links to. A target that opens with `/` starts
 * at the repo root. A link to a URL or to a place in the same doc is left out.
 */
function linkedFiles(file: string, text: string): string[] {
  // A link inside inline code is an example, not a link a reader can follow.
  const links = proseLines(text)
    .join("\n")
    .replace(/`[^`\n]*`/g, "")
    .matchAll(/\[[^\]]*\]\(([^)\s#]+)(?:#[^)]*)?\)/g);
  return [...links]
    .map((link) => link[1])
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target))
    .map((target) =>
      target.startsWith("/")
        ? path.posix.normalize(target.slice(1))
        : path.posix.normalize(path.posix.join(path.posix.dirname(file), target)),
    );
}

/** The top-level items of a list, bulleted or numbered, each without its marker. */
function itemsOf(lines: string[]): string[] {
  return lines.flatMap((line) => /^(?:[-*]|\d+\.)\s+(.+)$/.exec(line)?.[1] ?? []);
}

/**
 * The top-level bulleted items of a list, each joined with the indented lines
 * that continue it. An indented item is a note under its item and is left out.
 */
function topItems(lines: string[]): string[] {
  const items: string[] = [];
  let open = false;
  for (const line of lines) {
    const item = /^[-*]\s+(.+)$/.exec(line)?.[1];
    if (item) {
      items.push(item);
      open = true;
    } else if (open && /^\s+\S/.test(line) && !/^\s+(?:[-*]|\d+\.)\s/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
    } else {
      open = false;
    }
  }
  return items;
}

/**
 * The number of rows in the table of words: the rows of two filled cells that
 * follow the header "Word | What it is" and its delimiter row with no line
 * between them.
 */
function wordRows(lines: string[]): number {
  const header = lines.findIndex((line) => /^\|\s*Word\s*\|\s*What it is\s*\|\s*$/.test(line));
  if (header === -1 || !/^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|\s*$/.test(lines[header + 1] ?? "")) {
    return 0;
  }
  const rest = lines.slice(header + 2);
  const end = rest.findIndex((line) => !/^\|\s*[^|\s][^|]*\|\s*[^|\s][^|]*\|\s*$/.test(line));
  return end === -1 ? rest.length : end;
}

/**
 * The text under a numbered list that belongs to no numbered item: a bulleted
 * item, or a paragraph that stands by itself. An indented line continues the
 * item above it, and so does a line that follows an item with no blank line
 * between them.
 */
function unnumbered(lines: string[]): string[] {
  const found: string[] = [];
  let inItem = false;
  let inParagraph = false;
  for (const line of lines) {
    const bullet = /^[-*]\s+(.+)$/.exec(line)?.[1];
    if (bullet) found.push(bullet);
    else if (/^\d+\.\s+\S/.test(line)) inItem = true;
    else if (!line.trim()) inItem = false;
    else if (!inItem && !inParagraph && !/^\s/.test(line)) found.push(line.trim());
    inParagraph = Boolean(line.trim()) && !inItem && !bullet;
  }
  return found;
}

/** The first words of an item, enough to find it in its doc. */
function opening(item: string): string {
  return item.split(/\s+/).slice(0, 5).join(" ");
}

/** The gaps of one component doc: its six sections and what each must hold. */
function componentDocGaps(file: string, text: string): string[] {
  const sections = sectionsOf(text);
  const names = sections.map((section) => section.name);
  const gaps = SECTIONS.filter((name) => !names.includes(name)).map(
    (name) => `${file}: no "${name}"`,
  );
  for (const name of names) {
    if (!SECTIONS.includes(name)) gaps.push(`${file}: "${name}" is not one of the six sections`);
  }
  const known = names.filter((name) => SECTIONS.includes(name));
  const inOrder = SECTIONS.filter((name) => names.includes(name));
  if (known.join("\n") !== inOrder.join("\n")) gaps.push(`${file}: the sections are out of order`);

  for (const { name, lines } of sections) {
    if (!SECTIONS.includes(name)) continue;
    if (!lines.some((line) => line.trim())) {
      if (name !== DECISIONS) gaps.push(`${file}: "${name}" is empty`);
      continue;
    }
    if (name === "Concepts" && wordRows(lines) === 0) {
      gaps.push(`${file}: "Concepts" has no table of words`);
    }
    if (name === BEHAVIOR) {
      const numbers = lines.flatMap((line) => /^(\d+)\.\s+\S/.exec(line)?.[1] ?? []);
      if (numbers.length === 0) gaps.push(`${file}: "${BEHAVIOR}" has no numbered line`);
      for (const number of new Set(numbers.filter((n, at) => numbers.indexOf(n) !== at))) {
        gaps.push(`${file}: "${BEHAVIOR}" gives the number ${number} to two lines`);
      }
      // With no numbered line at all, the gap above already says it.
      for (const text of numbers.length === 0 ? [] : unnumbered(lines)) {
        gaps.push(`${file}: "${BEHAVIOR}" has a line with no number: "${opening(text)}"`);
      }
    }
    if (name === DECISIONS) {
      const first = lines.find((line) => line.trim()) ?? "";
      if (!/^###\s/.test(first)) {
        const entry = first.replace(/^(?:[-*]|\d+\.)\s+/, "");
        gaps.push(
          `${file}: "${DECISIONS}" has an entry under none of its three parts: "${opening(entry)}"`,
        );
      }
      for (const line of lines) {
        const kind = /^###\s+(.+?)\s*$/.exec(line)?.[1];
        if (kind && !DECISION_KINDS.includes(kind)) {
          gaps.push(`${file}: "${DECISIONS}" has a part "${kind}" that is not one of its three`);
        }
      }
    }
    if (ITEM_SECTIONS.includes(name)) {
      for (const item of itemsOf(lines)) {
        if (/^\*\*[^*]+\*\*/.test(item)) continue;
        gaps.push(
          `${file}: an item under "${name}" opens with no lead in bold: "${opening(item)}"`,
        );
      }
    }
  }
  return gaps;
}

/** The gaps of the list of components, of each listed component's doc, and of the folders they cover. */
function componentGaps(root: string): string[] {
  const text = read(root, COMPONENTS);
  const gaps: string[] = text === null ? [`${COMPONENTS}: missing`] : [];

  // A component is a top-level item, which may run over several lines.
  const lines = text === null ? [] : proseLines(text);
  const split = lines.findIndex((line) => NOT_COMPONENTS.test(line));
  const listed = split === -1 ? lines : lines.slice(0, split);
  const items = topItems(listed);
  if (text !== null && items.length === 0) gaps.push(`${COMPONENTS}: lists no component`);
  const covering: string[] = [];
  for (const item of split === -1 ? [] : topItems(lines.slice(split + 1))) {
    const named = /^`([^`]+?)\/?`(.*)$/.exec(item);
    if (!named) continue;
    covering.push(named[1]);
    if (!/\w/.test(named[2])) {
      gaps.push(`${COMPONENTS}: "Not components" names ${named[1]} with no reason`);
    }
  }

  const docs = new Set<string>();
  const owned = new Set<string>();
  for (const item of items) {
    const name = (/^\[([^\]]+)\]/.exec(item)?.[1] ?? item).trim();
    const [doc] = linkedFiles(COMPONENTS, item);
    if (!doc || path.posix.dirname(doc) !== COMPONENT_DOCS) {
      gaps.push(`${COMPONENTS}: component "${name}" has no link to its doc in ${COMPONENT_DOCS}/`);
      continue;
    }
    if (docs.has(doc)) gaps.push(`${COMPONENTS}: ${doc} is the doc of two components`);
    docs.add(doc);
    const folders = [...item.matchAll(/`([^`]+?)\/?`/g)].map((named) => named[1]);
    if (folders.length === 0) {
      gaps.push(`${COMPONENTS}: component "${name}" names no folder of code`);
    }
    // Two docs for one folder are two designs for the same code.
    for (const folder of new Set(folders.filter((named) => owned.has(named)))) {
      gaps.push(`${COMPONENTS}: ${folder} is named by two components`);
    }
    for (const folder of folders) owned.add(folder);
    covering.push(...folders);
    const docText = read(root, doc);
    gaps.push(...(docText === null ? [`${doc}: missing`] : componentDocGaps(doc, docText)));
    for (const folder of folders) {
      const agents = `${folder}/AGENTS.md`;
      const agentsText = read(root, agents);
      if (agentsText === null || !linkedFiles(agents, agentsText).includes(doc)) {
        gaps.push(`${agents}: no link to ${doc}`);
      }
    }
  }

  const dir = path.join(root, COMPONENT_DOCS);
  const written = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".md")) : [];
  for (const name of written.sort()) {
    const doc = `${COMPONENT_DOCS}/${name}`;
    if (docs.has(doc)) continue;
    // A doc that the list does not name is still held to the six sections.
    gaps.push(`${doc}: not listed in ${COMPONENTS}`);
    gaps.push(...componentDocGaps(doc, readFileSync(path.join(dir, name), "utf8")));
  }
  // Without the list no folder is covered, and one gap says so.
  for (const folder of text === null ? [] : codeFolders(root)) {
    const covered = covering.some((top) => folder === top || folder.startsWith(`${top}/`));
    if (!covered) gaps.push(`${COMPONENTS}: no component covers ${folder}`);
  }
  return gaps;
}

/**
 * The folders that hold Rome's code: each folder directly under a code root
 * that holds a file git does not ignore, except a folder that is a root
 * itself. A folder left behind with only ignored files, such as `node_modules`,
 * is not one, so a local run agrees with CI.
 */
function codeFolders(root: string): string[] {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...CODE_ROOTS],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.error || listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.error?.message ?? listed.stderr.toString()}`);
  }
  const files = listed.stdout.toString("utf8").split("\0");
  const folders = new Set<string>();
  for (const codeRoot of CODE_ROOTS) {
    for (const file of files) {
      const [name, ...rest] = file.startsWith(`${codeRoot}/`)
        ? file.slice(codeRoot.length + 1).split("/")
        : [];
      if (name && rest.length > 0) folders.add(`${codeRoot}/${name}`);
    }
  }
  // A set keeps the order of the roots, and git lists the files of a root by path.
  return [...folders].filter((folder) => !CODE_ROOTS.includes(folder));
}

/**
 * Every gap in the docs skeleton under `root`, known or not, each as one line
 * that opens with the file to change. The order is stable between runs.
 */
export function docsSkeletonGaps(root: string): string[] {
  const wholeProduct = WHOLE_PRODUCT.flatMap((file) => {
    const text = read(root, file);
    if (text === null) return [`${file}: missing`];
    const body = proseLines(text).filter((line) => line.trim() && !/^#{1,6}\s/.test(line));
    return body.length === 0 ? [`${file}: empty`] : [];
  });
  return [...wholeProduct, ...componentGaps(root)];
}

/**
 * Splits the gaps found against the known list: `fresh` are found and not
 * listed, `closed` are listed and no longer found. Both must be empty to pass.
 */
export function judge(
  found: string[],
  known: readonly string[],
): { fresh: string[]; closed: string[] } {
  return {
    fresh: found.filter((gap) => !known.includes(gap)),
    closed: known.filter((gap) => !found.includes(gap)),
  };
}

/** Prints the verdict. 0 no gap beyond the known list, 1 the list is out of date, 2 the check could not run. */
export function runCli(root: string): number {
  let found: string[];
  try {
    found = docsSkeletonGaps(root);
  } catch (error) {
    console.error("docs-skeleton: unexpected failure");
    console.error(error);
    return 2;
  }
  const { fresh, closed } = judge(found, KNOWN_GAPS);

  for (const gap of found) console.log(`  - ${gap}${fresh.includes(gap) ? "  (new)" : ""}`);
  for (const gap of fresh) console.error(`docs-skeleton: new gap: ${gap}`);
  for (const gap of closed) {
    console.error(`docs-skeleton: closed, remove it from lint/docs-skeleton-gaps.ts: ${gap}`);
  }
  if (fresh.length > 0 || closed.length > 0) return 1;

  console.log(`docs-skeleton: ${found.length} known gap(s), none new`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runCli(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")));
}
