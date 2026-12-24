import { Lexer, type Token, type Tokens } from "marked";

// How long Markdown reaches Telegram: tables as lists, since Telegram draws
// no table, and long text in messages Telegram takes, cut between blocks.
// Both Telegram clients send through these (MessagingClient.send splits text of any
// length).

/** The longest text one Telegram message holds, in UTF-16 code units. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/**
 * The Markdown with each table written as a list, one item per row and each
 * cell as `header: value`, since Telegram shows no table. A table inside a
 * code block is code, and stays as written.
 */
export function tablesAsLists(markdown: string): string {
  const tokens = new Lexer().lex(markdown);
  if (!tokens.some((token) => token.type === "table")) return markdown;
  return tokens
    .map((token) => (token.type === "table" ? tableAsList(token as Tokens.Table) : token.raw))
    .join("");
}

function tableAsList(table: Tokens.Table): string {
  const headers = table.header.map((cell) => cell.text.trim());
  const items = table.rows.map((row) => {
    const cells = row
      .map((cell, index) => {
        const value = cell.text.trim();
        if (!value) return null;
        return headers[index] ? `${headers[index]}: ${value}` : value;
      })
      .filter((cell): cell is string => cell !== null);
    return `- ${cells.join(" · ")}`;
  });
  // The raw table may end in blank lines that part it from the next block.
  const trailing = /\n*$/.exec(table.raw)?.[0] ?? "";
  return `${items.join("\n")}${trailing || "\n"}`;
}

/**
 * The Markdown cut into pieces that each `fits` one message, at block
 * boundaries: a paragraph, a list, a table or a code block stays whole when
 * it fits. A longer block is cut at its lines, and a code block's pieces
 * each get its fences, so no message opens a code block another closes. A
 * line that alone does not fit is cut where it must.
 */
export function splitMarkdown(markdown: string, fits: (chunk: string) => boolean): string[] {
  const text = markdown.trim();
  if (!text || fits(text)) return text ? [text] : [];
  const chunks: string[] = [];
  let current = "";
  for (const block of blocksOf(text)) {
    const joined = `${current}${block}`;
    if (fits(joined.trim())) {
      current = joined;
      continue;
    }
    if (current.trim()) chunks.push(current.trim());
    current = "";
    if (fits(block.trim())) {
      current = block;
      continue;
    }
    const pieces = cutBlock(block, fits);
    chunks.push(...pieces.slice(0, -1));
    // The cut pieces are trimmed, so the last one gets back the blank lines
    // that part it from the next block.
    current = `${pieces.at(-1) ?? ""}${/\n*$/.exec(block)?.[0] || "\n\n"}`;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** The text's top-level blocks, each with the blank lines after it. */
function blocksOf(text: string): string[] {
  const blocks: string[] = [];
  for (const token of new Lexer().lex(text)) {
    if (token.type === "space" && blocks.length > 0) blocks[blocks.length - 1] += token.raw;
    else blocks.push(token.raw);
  }
  return blocks;
}

function cutBlock(block: string, fits: (chunk: string) => boolean): string[] {
  const [token] = new Lexer().lex(block.trim()) as Token[];
  if (token?.type === "code" && /^\s*(```|~~~)/.test(token.raw)) {
    const lines = block.trim().split("\n");
    const open = lines[0]!;
    const close = open.trim().startsWith("~~~") ? "~~~" : "```";
    const body = lines.slice(1, lines.at(-1)?.trim().startsWith(close) ? -1 : undefined);
    return packLines(body, (chunk) => fits(`${open}\n${chunk}\n${close}`)).map(
      (chunk) => `${open}\n${chunk}\n${close}`,
    );
  }
  return packLines(block.trim().split("\n"), fits);
}

/** Lines packed into as few pieces as `fits` allows, oldest first. */
function packLines(lines: readonly string[], fits: (chunk: string) => boolean): string[] {
  const pieces: string[] = [];
  let current: string | null = null;
  for (const line of lines) {
    const joined: string = current === null ? line : `${current}\n${line}`;
    if (fits(joined)) {
      current = joined;
      continue;
    }
    if (current !== null) pieces.push(current);
    current = null;
    let rest = line;
    while (!fits(rest)) {
      const cut = longestFitting(rest, fits);
      pieces.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    current = rest;
  }
  if (current !== null && current !== "") pieces.push(current);
  return pieces;
}

/** The length of the longest prefix of `line` that fits, at least one character. */
function longestFitting(line: string, fits: (chunk: string) => boolean): number {
  let low = 1;
  let high = line.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(line.slice(0, mid))) low = mid;
    else high = mid - 1;
  }
  return low;
}
