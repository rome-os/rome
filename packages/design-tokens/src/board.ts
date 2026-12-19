// The ArtiDeck board that shows the tokens at work: the main screens of the
// web dashboard, the iOS app and the Android app in both modes, each drawn after
// a real screen of its app (the lists below say which); the surface ladders; the
// contrast of the declared text pairs; and every theme's scale. Every color comes
// from the tokens. The board is generated; edit this file, not its pages.

import { AppScreens } from "./board/app.ts";
import type { Platform } from "./tokens.ts";
import {
  type Assets,
  type Colors,
  css,
  DESKTOP,
  esc,
  type Mode,
  PHONE,
  page,
} from "./board/kit.ts";
import { type WebTokens, WebScreens } from "./board/web.ts";
import { nativeColors, pairContrast, TEXT_PAIRS } from "./checks.ts";
import { hex, lstar, over, parseCss, type Rgba } from "./color.ts";
import { palette, THEME_IDS, type Tokens } from "./tokens.ts";

export { AppScreens } from "./board/app.ts";
export { assets, css, page } from "./board/kit.ts";
export { type Colors, type Mode, nativeColors } from "./checks.ts";
export type { WebTokens } from "./board/web.ts";

/** A file of the board, relative to its directory. */
export type BoardFile = { path: string; content: string };
export type Board = { id: string; page: string; title: string; w: number; h: number; html: string };

// ─── Ladders, contrast, scales ────────────────────────────────────────────────

const APP_LADDER = [
  "canvas",
  "surface-sunken",
  "surface-raised",
  "surface-floating",
  "surface-overlay",
  "glass",
  "drawer",
  "drawer-selected",
  "fill-subtle",
  "fill",
  "fill-strong",
];
const WEB_LADDER = [
  "chat-canvas",
  "background",
  "app-canvas",
  "surface",
  "surface-muted",
  "surface-elevated",
  "muted",
  "secondary",
  "surface-hover",
  "border",
  "border-strong",
];

function ladder(
  title: string,
  names: string[],
  colors: Colors,
  base: string,
): { html: string; h: number } {
  const ground = colors[base] as Rgba;
  const ink = lstar(ground) > 50 ? parseCss("#1a130f") : parseCss("#f4f3ef");
  const rows = names
    .filter((n) => colors[n])
    .map((n) => {
      const raw = colors[n] as Rgba;
      const flat = raw.a < 1 ? over(raw, ground) : raw;
      return { n, raw, flat, l: lstar(flat) };
    })
    .sort((a, b) => a.l - b.l);
  const body = rows
    .map(({ n, raw, flat, l }) => {
      const d = l - lstar(ground);
      const below = d < -0.5;
      const step =
        n === base
          ? "page"
          : `${d >= 0 ? "+" : ""}${d.toFixed(1)}${below ? " below the page" : ""}`;
      return `<div style="display:flex;align-items:center;gap:12px;padding:6px 0"><span style="width:64px;height:40px;border-radius:10px;background:${css(raw)};border:0.5px solid ${css({ ...ink, a: 0.15 })}"></span><span style="flex:1"><b style="font-weight:600">${n}</b><div class="mono" style="opacity:.7">${css(raw)}${raw.a < 1 ? ` → ${hex(flat)}` : ""}</div></span><span class="mono" style="text-align:right">L* ${l.toFixed(1)}<div style="${below ? "color:#e5484d;font-weight:600" : "opacity:.7"}">${step}</div></span></div>`;
    })
    .join("");
  return {
    html: `<div style="padding:20px 24px;color:${css(ink)}"><div style="font-size:16px;font-weight:600;margin-bottom:8px">${esc(title)}</div>${body}</div>`,
    h: 70 + rows.length * 53,
  };
}

function contrastTable(light: Colors, dark: Colors): { html: string; h: number } {
  const cell = (r: number, bar: number) =>
    `<td class="mono" style="${r < bar ? "color:#e5484d;font-weight:600" : ""}">${r.toFixed(2)}:1${r < bar ? " ✗" : ""}</td>`;
  const rows = TEXT_PAIRS.map(
    ([fg, bg, bar]) =>
      `<tr><td>${fg} on ${bg}</td><td class="mono">${bar}:1</td>${cell(pairContrast(light, fg, bg), bar)}${cell(pairContrast(dark, fg, bg), bar)}</tr>`,
  ).join("");
  return {
    html: `<div style="padding:20px 24px"><div style="font-size:16px;font-weight:600;margin-bottom:8px">App text pairs (WCAG 2)</div><table><tr><th>Pair</th><th>Bar</th><th>Light</th><th>Dark</th></tr>${rows}</table><p style="font-size:12px;opacity:.7">A translucent fill is laid over the page first. <code>faint</code> is below AA by design, as the web's <code>subtle-foreground</code>; the destructive label on its tint holds the large-text bar.</p></div>`,
    h: 140 + TEXT_PAIRS.length * 29,
  };
}

function scale(tokens: Tokens, theme: string): { html: string; h: number; w: number } {
  const ramps = new Map<string, [string, string][]>();
  for (const [k, v] of Object.entries(palette(tokens, theme))) {
    const i = k.lastIndexOf("-");
    ramps.set(k.slice(0, i), [...(ramps.get(k.slice(0, i)) ?? []), [k.slice(i + 1), v]]);
  }
  const rows = [...ramps]
    .map(([ramp, steps]) => {
      const cells = steps
        .map(([step, v]) => {
          const c = parseCss(v);
          const ink = lstar(c) > 55 ? "#1a130f" : "#f4f3ef";
          return `<div style="width:62px;height:62px;border-radius:8px;background:${v};color:${ink};padding:5px;display:flex;flex-direction:column;justify-content:space-between;border:0.5px solid rgb(0 0 0 / .08)"><b style="font-size:11px">${step}</b><span class="mono" style="font-size:9px">${hex(c)}<br>L*${lstar(c).toFixed(0)}</span></div>`;
        })
        .join("");
      return `<div style="display:flex;align-items:flex-start;gap:10px;padding:5px 0"><div style="width:64px;font-weight:500;padding-top:4px">${ramp}</div><div style="display:flex;flex-wrap:wrap;gap:4px;width:${22 * 66}px">${cells}</div></div>`;
    })
    .join("");
  return {
    html: `<div style="padding:20px 24px"><div style="font-size:18px;font-weight:600;margin-bottom:10px">${theme}</div>${rows}</div>`,
    h: 70 + ramps.size * 72,
    w: 1580,
  };
}

// ─── Assembly ─────────────────────────────────────────────────────────────────

/** Lays boards out in rows (one per id prefix before the mode), and writes `canvas.json` plus one HTML file per board. */
export function canvas(
  title: string,
  pages: { id: string; name: string }[],
  boards: Board[],
): BoardFile[] {
  const files: BoardFile[] = [];
  const entries: Record<string, unknown> = {};
  const cursor = new Map<string, { x: number; y: number; rowH: number; row: string }>();
  for (const b of boards) {
    const row = b.id.replace(/-(light|dark)(-.*)?$/, "-$1");
    const at = cursor.get(b.page) ?? { x: 0, y: 0, rowH: 0, row };
    if (at.row !== row && at.x > 0) {
      at.x = 0;
      at.y += at.rowH + 120;
      at.rowH = 0;
    }
    at.row = row;
    entries[b.id] = {
      file: `pages/${b.id}.html`,
      page: b.page,
      x: at.x,
      y: at.y,
      w: b.w,
      h: b.h,
      title: b.title,
      interactive: false,
      props: {},
    };
    at.x += b.w + 80;
    at.rowH = Math.max(at.rowH, b.h);
    cursor.set(b.page, at);
    files.push({ path: `pages/${b.id}.html`, content: b.html });
  }
  files.push({
    path: "canvas.json",
    content: `${JSON.stringify({ version: 1, title, activePage: pages[0]?.id, pages, boards: entries }, null, 2)}\n`,
  });
  return files;
}

/** An `AppScreens` method that draws one screen. */
type AppScreen =
  | "login"
  | "chat"
  | "thread"
  | "chatMenu"
  | "drawer"
  | "overlays"
  | "search"
  | "tasks"
  | "outputs"
  | "settings"
  | "aiTools"
  | "connections";

/** Each app's screens: the board id, the method that draws it, and its title. */
export const APP_SCREENS: Record<Platform, [string, AppScreen, string][]> = {
  ios: [
    ["login", "login", "Sign-in"],
    ["chat", "chat", "Chat with a question and an approval"],
    ["thread", "thread", "Chat with settled task cards"],
    ["drawer", "drawer", "Drawer"],
    ["overlays", "overlays", "Message menu and share sheet"],
    ["search", "search", "Search"],
    ["tasks", "tasks", "Agent page · Tasks"],
    ["outputs", "outputs", "Agent page · Outputs"],
    ["settings", "settings", "Settings"],
    ["ai-tools", "aiTools", "Settings · AI tools"],
    ["connections", "connections", "Settings · Connections"],
  ],
  android: [
    ["login", "login", "Sign-in"],
    ["chat", "chat", "Chat"],
    ["chat-menu", "chatMenu", "Chat menu"],
    ["overlays", "overlays", "Message menu and share sheet"],
    ["drawer", "drawer", "Drawer"],
    ["tasks", "tasks", "Agent page · Tasks"],
    ["outputs", "outputs", "Agent page · Outputs"],
    ["settings", "settings", "Settings"],
    ["ai-tools", "aiTools", "Settings · AI tools"],
    ["connections", "connections", "Settings · Connections"],
  ],
};

/** A `WebScreens` method that draws one screen. */
type WebScreen =
  | "chat"
  | "thread"
  | "search"
  | "tasks"
  | "routines"
  | "projects"
  | "apps"
  | "memory"
  | "settingsGeneral"
  | "settingsConnections"
  | "settingsAdvanced";

/** The dashboard's screens: the board id, the method that draws it, and its title. */
export const WEB_SCREENS: [string, WebScreen, string][] = [
  ["chat", "chat", "New chat"],
  ["thread", "thread", "Chat with a menu"],
  ["search", "search", "Search palette"],
  ["tasks", "tasks", "Tasks overview"],
  ["routines", "routines", "Routines"],
  ["projects", "projects", "Projects"],
  ["apps", "apps", "Apps"],
  ["memory", "memory", "Memory"],
  ["settings-general", "settingsGeneral", "Settings · General"],
  ["settings-connections", "settingsConnections", "Settings · Connections"],
  ["settings-advanced", "settingsAdvanced", "Settings · Advanced"],
];

/** One platform's app screens in both modes, from a color set per mode. */
export function appBoards(
  os: Platform,
  colors: Record<Mode, Colors>,
  a: Assets,
  pageId: string = os,
  prefix: string = os,
): Board[] {
  const boards: Board[] = [];
  const label = os === "ios" ? "iOS" : "Android";
  for (const mode of ["light", "dark"] as Mode[]) {
    const screens = new AppScreens(colors[mode], mode, os, a);
    for (const [id, draw, name] of APP_SCREENS[os]) {
      boards.push({
        id: `${prefix}-${mode}-${id}`,
        page: pageId,
        title: `${label} · ${name} · ${mode}`,
        ...PHONE,
        html: page(
          `${label} ${name} ${mode}`,
          screens[draw](),
          css(colors[mode].bg as Rgba),
          css(colors[mode].fg as Rgba),
          PHONE,
        ),
      });
    }
  }
  return boards;
}

/** The tracked board: everything drawn from the current tokens. */
export function tokenBoard(tokens: Tokens, web: Record<Mode, WebTokens>, a: Assets): BoardFile[] {
  const boards: Board[] = [];
  const modes: Mode[] = ["light", "dark"];
  for (const mode of modes) {
    const screens = new WebScreens(web[mode], a, mode);
    const bg = css(web[mode].colors.background as Rgba);
    const fg = css(web[mode].colors.foreground as Rgba);
    for (const [id, draw, name] of WEB_SCREENS)
      boards.push({
        id: `web-${mode}-${id}`,
        page: "web",
        title: `Web · ${name} · ${mode}`,
        ...DESKTOP,
        html: page(`Web ${name} ${mode}`, screens[draw](), bg, fg, DESKTOP),
      });
  }
  const app = (os: Platform) => ({
    light: nativeColors(tokens, "light", os),
    dark: nativeColors(tokens, "dark", os),
  });
  boards.push(...appBoards("ios", app("ios"), a), ...appBoards("android", app("android"), a));

  const android = app("android");
  for (const mode of modes) {
    const l = ladder(`App surfaces · ${mode}`, APP_LADDER, android[mode], "bg");
    boards.push({
      id: `ladder-app-${mode}`,
      page: "surfaces",
      title: `App surface ladder · ${mode}`,
      w: 460,
      h: l.h,
      html: page(`App surfaces ${mode}`, l.html, css(android[mode].bg as Rgba), "inherit"),
    });
  }
  for (const mode of modes) {
    const l = ladder(`Web surfaces (Ember) · ${mode}`, WEB_LADDER, web[mode].colors, "chat-canvas");
    boards.push({
      id: `ladder-web-${mode}`,
      page: "surfaces",
      title: `Web surface ladder · ${mode}`,
      w: 460,
      h: l.h,
      html: page(
        `Web surfaces ${mode}`,
        l.html,
        css(web[mode].colors["chat-canvas"] as Rgba),
        "inherit",
      ),
    });
  }
  const t = contrastTable(android.light, android.dark);
  boards.push({
    id: "contrast-app",
    page: "surfaces",
    title: "App text contrast",
    w: 520,
    h: t.h,
    html: page("App text contrast", t.html, "#ffffff", "#1a130f"),
  });
  for (const id of THEME_IDS) {
    const s = scale(tokens, id);
    boards.push({
      id: `scale-${id}`,
      page: "scales",
      title: `Scale · ${id}`,
      w: s.w,
      h: s.h,
      html: page(`Scale ${id}`, s.html, "#ffffff", "#1a130f"),
    });
  }
  return canvas(
    "Rome design tokens",
    [
      { id: "web", name: "Web" },
      { id: "ios", name: "iOS" },
      { id: "android", name: "Android" },
      { id: "surfaces", name: "Surfaces and contrast" },
      { id: "scales", name: "Scales" },
    ],
    boards,
  );
}
