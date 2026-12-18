import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isMap, isNode, isScalar, parseDocument } from "yaml";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import { getProfileMemoryDir } from "../paths.js";

const log = createLogger("voice-terms");

export const MAX_VOICE_TERMS = 150;
export const MAX_VOICE_TERM_CHARS = 40;
// Leaves room below the provider's context limit, including for CJK text.
export const MAX_VOICE_TERMS_CHARS = 3_000;

/**
 * The file Dream creates, from the template in rome_apps/dream/src/agents/dream.yaml,
 * with the list on. Settings creates the same file when there is none yet.
 */
export const VOICE_TERMS_TEMPLATE = `---
send: on
---
# Voice terms

These names and terms help dictation and voice conversations spell what you say correctly.
Rome sends the list to the transcription provider only while \`send\` above is \`on\`, \`true\`,
or \`yes\`.

Dream builds Learned from memory and from your own messages in dashboard chats, and
updates it each time it runs. Dream does not change Mine, Never, or \`send\`. Put each term
on its own line starting with \`- \`: under Mine to add it, or under Never to keep it from
being sent.

## Mine

## Learned

## Never
`;

/** Whether the front matter opts in, or undefined when it is missing or invalid. */
function frontMatterSend(lines: string[]): boolean | undefined {
  if (lines[0] !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  if (end === -1) {
    log.warn("malformed voice terms; continuing without terms");
    return undefined;
  }
  try {
    const document = parseDocument(lines.slice(1, end).join("\n"));
    if (document.errors.length || document.warnings.length || !isMap(document.contents)) {
      log.warn("malformed voice terms; continuing without terms");
      return undefined;
    }
    const send = document.get("send");
    return send === true || (typeof send === "string" && /^(on|true|yes)$/i.test(send));
  } catch {
    log.warn("malformed voice terms; continuing without terms");
    return undefined;
  }
}

/** Missing, invalid or any other value is off. */
const sendOn = (lines: string[]) => frontMatterSend(lines) === true;

/** Returns only opted-in, filtered terms, with Mine before Learned. Invalid files yield no terms. */
export function parseVoiceTerms(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  if (!sendOn(lines)) return [];
  const end = lines.indexOf("---", 1);

  const sections: Record<string, string[]> = { mine: [], learned: [], never: [] };
  let section: string | undefined;
  for (const line of lines.slice(end + 1)) {
    if (/^#{1,6}\s/.test(line)) {
      section = /^##\s+(Mine|Learned|Never)\s*$/i.exec(line)?.[1].toLowerCase();
      continue;
    }
    const item = /^\s*[-*] (.+)$/.exec(line)?.[1].trim();
    if (section && item) sections[section].push(item);
  }
  const seen = new Set(sections.never.map((term) => term.toLowerCase()));
  const terms: string[] = [];
  let chars = 0;
  for (const term of [...sections.mine, ...sections.learned]) {
    const key = term.toLowerCase();
    if (
      seen.has(key) ||
      term.length > MAX_VOICE_TERM_CHARS ||
      /@|:\/\/|www\.|[A-Za-z0-9_-]{24}/i.test(term) ||
      /^(?:[/\\]|\.\.?[/\\]|~[/\\]|[A-Za-z]:[/\\])/.test(term) ||
      (term.match(/[/\\]/g)?.length ?? 0) >= 2 ||
      (term.match(/\d/g)?.length ?? 0) >= 6
    )
      continue;
    if (terms.length === MAX_VOICE_TERMS || chars + term.length > MAX_VOICE_TERMS_CHARS) break;
    seen.add(key);
    terms.push(term);
    chars += term.length;
  }
  return terms;
}

const voiceTermsFile = () => path.join(getProfileMemoryDir(), "voice-terms.md");

/** Reads once per listening session. Missing or unreadable files never block dictation. */
export async function readVoiceTerms(file = voiceTermsFile()): Promise<string[]> {
  try {
    return parseVoiceTerms(await readFile(file, "utf8"));
  } catch {
    // File errors can contain private paths. Do not include their details.
    log.warn("could not read voice terms; continuing without terms");
    return [];
  }
}

/**
 * The file with its `send` value set to `on` or `off`, or the template with it
 * when there is no file. Only that value changes, or a `send` line is added.
 * Null when the front matter is not valid YAML, which the guardian must fix first.
 */
export function withVoiceTermsSend(markdown: string | null, send: boolean): string | null {
  const value = send ? "on" : "off";
  if (markdown === null) return VOICE_TERMS_TEMPLATE.replace("send: on", `send: ${value}`);
  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines[0] !== "---") return ["---", `send: ${value}`, "---", markdown].join(eol);
  const end = lines.indexOf("---", 1);
  if (end === -1) return null;
  // Offsets into the file: the front matter runs from the line after the
  // opening `---` to the start of the closing one.
  const from = markdown.indexOf("\n") + 1;
  let to = from;
  for (let i = 1; i < end; i++) to = markdown.indexOf("\n", to) + 1;
  const frontMatter = markdown.slice(from, to);
  const document = parseDocument(frontMatter);
  const contents = document.contents;
  if (document.errors.length || document.warnings.length || (contents !== null && !isMap(contents)))
    return null;
  const pair = contents?.items.find((item) => isScalar(item.key) && item.key.value === "send");
  if (!pair) return `${markdown.slice(0, from)}send: ${value}${eol}${markdown.slice(from)}`;
  const range = isNode(pair.value) ? pair.value.range : undefined;
  if (!range) return null;
  // `send:` with no value has an empty range, after the colon or before a comment.
  const empty = range[0] === range[1];
  const before = empty && !/\s/.test(frontMatter[range[0] - 1]) ? " " : "";
  const after = empty && frontMatter[range[1]] === "#" ? " " : "";
  const text = before + value + after;
  // A block value's range takes its line ending, which the new value keeps.
  const ending = /\r?\n$/.exec(frontMatter.slice(range[0], range[1]))?.[0] ?? "";
  return markdown.slice(0, from + range[0]) + text + ending + markdown.slice(from + range[1]);
}

const readIfPresent = (file: string) =>
  readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

/**
 * Whether the terms are on, and whether the file exists yet. A missing file
 * reads as on, the value it is created with, though no terms are sent until
 * it exists.
 */
export async function readVoiceTermsSend(
  file = voiceTermsFile(),
): Promise<{ send: boolean; exists: boolean }> {
  const markdown = await readIfPresent(file);
  if (markdown === null) return { send: true, exists: false };
  return { send: sendOn(markdown.replace(/\r\n/g, "\n").split("\n")), exists: true };
}

// Saves run one at a time, so none reads a file another is replacing.
let saving: Promise<unknown> = Promise.resolve();
function queued<T>(task: () => Promise<T>): Promise<T> {
  const run = saving.then(task);
  saving = run.catch(() => {});
  return run;
}

/**
 * Puts `text` in place of `file` whole, through a temporary file, so a reader
 * never sees a half-written list. False, changing nothing, when the file no
 * longer holds `expected`: Memory or Dream wrote it after it was read.
 */
export async function replaceIfUnchanged(file: string, text: string, expected: string) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text);
    if ((await readIfPresent(file)) !== expected) return false;
    await rename(temp, file);
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

/** Writes `text` only where there is no file yet. False when one exists. */
async function createOnly(file: string, text: string) {
  try {
    await writeFile(file, text, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Sets the `send` value, creating the file from the template when there is
 * none. False, leaving the file unchanged, when the front matter is invalid,
 * the file is empty (another writer may be partway through it), the result
 * would not read back as `send`, or another writer changed the file meanwhile.
 */
export function saveVoiceTermsSend(send: boolean, file = voiceTermsFile()): Promise<boolean> {
  return queued(async () => {
    const markdown = await readIfPresent(file);
    if (markdown === "") return false;
    const next = withVoiceTermsSend(markdown, send);
    // Valid front matter that reads back as asked, or nothing is written.
    if (next === null || frontMatterSend(next.replace(/\r\n/g, "\n").split("\n")) !== send)
      return false;
    if (next === markdown) return true;
    return markdown === null ? createOnly(file, next) : replaceIfUnchanged(file, next, markdown);
  });
}

/** Creates the file from the template, with the list on, unless it exists. */
export function createVoiceTermsFile(file = voiceTermsFile()): Promise<void> {
  return queued(async () => {
    await createOnly(file, VOICE_TERMS_TEMPLATE);
  });
}

/** Set in `settings` once {@link turnVoiceTermsOnOnce} has run. */
export const VOICE_TERMS_ON_DONE_KEY = "backfill.voiceTermsOn";

/**
 * The list was off by default before it was on, so a file that is off turns
 * on, once per instance: a `settings` key records the run, and a list the
 * guardian turns off afterwards stays off. Only the `send` value changes, as
 * with the Settings switch, so Mine, Learned and Never stay as they are. A file
 * whose front matter cannot be read is left alone. It runs at startup, before
 * Dream or Memory can write the file. A failure to read the file is logged and
 * retried at the next start.
 */
export async function turnVoiceTermsOnOnce(
  settings: Pick<SettingsRepository, "get" | "set">,
  file = voiceTermsFile(),
): Promise<void> {
  try {
    if ((await settings.get(VOICE_TERMS_ON_DONE_KEY)) !== null) return;
    const { send, exists } = await readVoiceTermsSend(file);
    if (exists && !send) {
      if (await saveVoiceTermsSend(true, file)) log.info("turned voice terms on");
      else log.warn("could not turn voice terms on; leaving the file as it is");
    }
    await settings.set(VOICE_TERMS_ON_DONE_KEY, true);
  } catch {
    // File errors can contain private paths. Do not include their details.
    log.warn("could not turn voice terms on; trying again at the next start");
  }
}
