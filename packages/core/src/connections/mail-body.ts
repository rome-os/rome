// The plain text of a mail's full body, as Gmail and Graph give it.

import type TurndownService from "turndown";
import { requireOnFirstUse } from "../lib/require-on-first-use.js";

const turndown = requireOnFirstUse<typeof TurndownService>("turndown");

export function mailHtmlToText(html: string): string {
  const Turndown = turndown();
  const converter = new Turndown();
  converter.escape = (text) => text;
  converter.remove(["script", "style"]);
  converter.addRule("text-only", {
    filter: () => true,
    replacement: (content, node) => {
      const block = ["P", "DIV", "BR", "LI", "TR", "H1", "H2", "H3"].includes(node.nodeName);
      return block ? "\n" + content + "\n" : content;
    },
  });
  converter.addRule("omit-executable", { filter: ["script", "style"], replacement: () => "" });
  return converter.turndown(html);
}

export type GmailPart = {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; size?: number };
  parts?: GmailPart[];
};
export function gmailBody(part: GmailPart): {
  text: string;
  attachments: { name: string; size: number }[];
} {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: { name: string; size: number }[] = [];
  const visit = (p: GmailPart) => {
    if (p.filename) {
      attachments.push({ name: p.filename, size: p.body?.size ?? 0 });
      return;
    }
    if (p.body?.data) {
      const text = Buffer.from(p.body.data, "base64url").toString("utf8");
      if (p.mimeType === "text/plain") plain.push(text);
      else if (p.mimeType === "text/html") html.push(mailHtmlToText(text));
    }
    for (const child of p.parts ?? []) visit(child);
  };
  visit(part);
  return { text: (plain.length ? plain : html).join("\n"), attachments };
}
