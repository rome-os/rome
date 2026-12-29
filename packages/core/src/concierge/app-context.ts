/** Escapes what an app wrote, so it cannot close the block or open another. */
function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One agent, skill or action of an app, as an app chat names it. */
export interface AppArtifactLine {
  name: string;
  description: string;
}

/**
 * What an app chat tells the Concierge about its app
 * (docs/domains/chats.md#app-chat): the app's name and description, what it
 * contributes, and its source folder when it is installed from source.
 */
export interface AppDescription {
  name: string;
  description: string;
  agents: AppArtifactLine[];
  skills: AppArtifactLine[];
  actions: AppArtifactLine[];
  /** Under the projects folder, such as `apps/weather`; null for an app not installed from source. */
  sourceFolder: string | null;
}

/** The most agents, skills or actions of each kind the block names. */
export const APP_CONTEXT_ITEM_LIMIT = 10;
const ITEM_DESCRIPTION_LIMIT = 120;
const PAGE_LIMIT = 500;
// An app's author can write a `description` of any length. This only stops an
// extreme one from pushing the agents, skills and actions out of the block.
const DESCRIPTION_LIMIT = 4000;
const BLOCK_LIMIT = 10_000;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function itemLines(label: string, items: readonly AppArtifactLine[]): string[] {
  if (items.length === 0) return [`${label}: none`];
  const shown = items.slice(0, APP_CONTEXT_ITEM_LIMIT);
  const more = items.length - shown.length;
  return [
    `${label}:`,
    ...shown.map(
      (item) =>
        `- ${xmlEscape(item.name)}: ${xmlEscape(clip(item.description, ITEM_DESCRIPTION_LIMIT))}`,
    ),
    ...(more > 0 ? [`- … and ${more} more`] : []),
  ];
}

/**
 * The `<app_context>` header of an app chat's turns: the app the chat is
 * with, and `page`, the link to the page of the app the person has open
 * beside the chat. `app` is null for an app that is not installed now. The
 * block stays the same while nothing in it changes, so the thread reads it
 * again only when it does (core/sticky-headers.ts).
 */
export function appContextBlock(appId: string, app: AppDescription | null, page: string): string {
  if (!app) {
    return [
      "<app_context>",
      `This chat is about the app with id ${xmlEscape(appId)}, which is not installed now.`,
      "</app_context>",
    ].join("\n");
  }
  // A task finds the app's source by its folder, and the page is what the
  // person sees, so these stay when the rest is cut.
  const end = [
    ...(app.sourceFolder ? [`Source folder: ${xmlEscape(app.sourceFolder)}`] : []),
    `Page: ${xmlEscape(page)}`,
  ].join("\n");
  let about = [
    `This chat is about the app ${xmlEscape(app.name)} (id ${xmlEscape(appId)}), open beside the chat.`,
    `Description: ${xmlEscape(clip(app.description, DESCRIPTION_LIMIT))}`,
    ...itemLines("Agents", app.agents),
    ...itemLines("Skills", app.skills),
    ...itemLines("Actions", app.actions),
  ].join("\n");
  const room = BLOCK_LIMIT - end.length - 1;
  if (about.length > room) {
    const marker = "\n… (truncated)";
    about = about.slice(0, room - marker.length).trimEnd() + marker;
  }
  return `<app_context>\n${about}\n${end}\n</app_context>`;
}

/** The link to app `appId`'s home page, as an app chat names it while no page is known. */
export function appHomePath(appId: string): string {
  return `/apps/${encodeURIComponent(appId)}`;
}

/**
 * The link to the page of app `appId` that `url` shows, as the dashboard
 * opens it beside a chat: `/apps/<id>/<route>?<query>`. `url` is the address
 * of the app's tab, absolute or a path, under `/full/apps/<id>` or
 * `/apps/<id>`. Null when it is not a page of that app.
 */
export function appPagePath(appId: string, url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://rome.invalid");
  } catch {
    return null;
  }
  const home = appHomePath(appId);
  const path = parsed.pathname.startsWith("/full/")
    ? parsed.pathname.slice("/full".length)
    : parsed.pathname;
  if (path !== home && !path.startsWith(`${home}/`)) return null;
  const link = `${path}${parsed.search}${parsed.hash}`;
  return link.length > PAGE_LIMIT ? home : link;
}
