// Links that only the dashboard opens, made to open off it. An agent writes a
// file as a root-relative dashboard route (`/projects/…`) and the Concierge
// names a task chat with its task link (`#rome-task=…`,
// docs/domains/chats.md#task-link). A platform or a mail client has no
// dashboard page to resolve them against, so outbound text gets this
// instance's public address in front, or only the link's text where the
// instance has none. A device link (`#rome-device=…`,
// docs/domains/chats.md#device-link) opens nothing, so it is always its text.

import { DEVICE_LINK_HREF } from "@rome/api-types/device-link";
import { TASK_LINK_HREF } from "@rome/api-types/task-link";
import { marked, type Tokens } from "marked";

const MARKDOWN_OPTIONS = { gfm: true, breaks: true } as const;

// A root-relative href is a dashboard route, the shape the agent charter gives
// file links. `//host` names another host and stays as written.
export function isRootRelative(href: string): boolean {
  return href.startsWith("/") && !href.startsWith("//");
}

// The dashboard route a task link or a root-relative href opens, or null for
// any other href: a task link opens its task chat.
function dashboardRoute(href: string): string | null {
  if (href.startsWith(TASK_LINK_HREF)) return `/chat/${href.slice(TASK_LINK_HREF.length)}`;
  return isRootRelative(href) ? href : null;
}

/**
 * `markdown` with each link to a dashboard route, a task link or a
 * root-relative href, opening on `origin`, this instance's public address.
 * Without one, such a link becomes its text, and a definition stays as
 * written. A device link becomes its text with or without one. Only the lexer's link and definition tokens are candidates, so code
 * never is. A token is rewritten by replacing its source text, which is exact
 * only while every occurrence of that text is the token itself: text that also
 * appears inside a code sample stays as written.
 */
export function dashboardLinks(markdown: string, origin: string | null): string {
  if (!markdown.includes("](") && !markdown.includes("]:")) return markdown;
  const links = new Map<string, { resolved: string | null; count: number }>();
  marked.walkTokens(marked.lexer(markdown, MARKDOWN_OPTIONS), (token) => {
    if (token.type !== "link" && token.type !== "def") return;
    const link = token as Tokens.Link | Tokens.Def;
    const device = link.href.startsWith(DEVICE_LINK_HREF);
    const route = device ? null : dashboardRoute(link.href);
    if (!device && route === null) return;
    const seen = links.get(link.raw);
    if (seen) {
      seen.count++;
      return;
    }
    const resolved =
      origin && route !== null
        ? withDestination(link, origin + route)
        : link.type === "link"
          ? link.text
          : null;
    links.set(link.raw, { resolved, count: 1 });
  });
  let text = markdown;
  for (const [raw, { resolved, count }] of links) {
    if (resolved !== null && markdown.split(raw).length - 1 === count) {
      text = text.split(raw).join(resolved);
    }
  }
  return text;
}

// The token's source with its destination replaced by `href`. The
// destination follows the last `](` of `[label](dest "title")`, or the `]:` of
// `[label]: dest`, after optional spaces and `<`. The last, because a label
// can quote link syntax. A destination written with backslash escapes does not
// read as `href` and stays as written, and so does a reference such as
// `[label][ref]`, whose destination sits on its definition.
function withDestination(token: Tokens.Link | Tokens.Def, href: string): string | null {
  const opener = token.raw.lastIndexOf(token.type === "link" ? "](" : "]:");
  if (opener === -1) return null;
  const lead = /^\s*<?/.exec(token.raw.slice(opener + 2))?.[0] ?? "";
  const start = opener + 2 + lead.length;
  if (!token.raw.startsWith(token.href, start)) return null;
  return token.raw.slice(0, start) + href + token.raw.slice(start + token.href.length);
}
