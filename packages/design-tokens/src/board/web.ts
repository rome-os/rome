// The dashboard's main screens on a desktop, drawn from a theme's semantic
// tokens as `themes.ts` maps them: the sidebar and the chat with a menu open,
// and Settings with the kit's controls under a dialog. The content is made up.

import { type Assets, type Colors, css, type Icon } from "./kit.ts";

/** One theme half: its colors by semantic name, and its shadow steps as CSS. */
export type WebTokens = { colors: Colors; shadows: Record<string, string> };

export class WebScreens {
  private readonly t: WebTokens;
  private readonly a: Assets;
  private readonly dark: boolean;

  constructor(tokens: WebTokens, assets: Assets, mode: "light" | "dark" = "light") {
    this.t = tokens;
    this.a = assets;
    this.dark = mode === "dark";
  }

  private c(name: string): string {
    const v = this.t.colors[name];
    if (!v) throw new Error(`No web token ${name}`);
    return css(v);
  }

  private shadow(step: 1 | 4 | 10 | 25) {
    return this.t.shadows[`rome-shadow-${step}`] ?? "none";
  }

  private icon(name: Icon, size = 16) {
    return `<svg class="ic" style="width:${size}px;height:${size}px" viewBox="0 0 960 960" aria-hidden="true">${this.a.icons[name]}</svg>`;
  }

  private frame(sidebar: string, main: string, overlay = "") {
    return `<div class="screen" style="display:flex;background:${this.c("background")};color:${this.c("foreground")};font-family:'Funnel Sans',ui-sans-serif,system-ui,sans-serif;font-size:14px">
<aside style="width:256px;flex:none;border-right:1px solid ${this.c("border-strong")};padding:12px 8px;display:flex;flex-direction:column;gap:2px;background:${this.c("background")}">${sidebar}</aside>
<main style="flex:1;min-width:0;position:relative;background:${this.c("chat-canvas")}">${main}</main>${overlay}</div>`;
  }

  private sidebar(selected: string) {
    const row = (icon: Icon, text: string, opts: { unread?: number; dot?: boolean } = {}) => {
      const on = text === selected;
      const style = on
        ? // The sidebar's ACTIVE_CLASS: a card, lifted to `surface-hover` in the dark.
          `background:${this.c(this.dark ? "surface-hover" : "surface")};box-shadow:${this.shadow(4)};outline:1px solid ${css({ ...(this.t.colors.border ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.7 })}`
        : "";
      const badge = opts.unread
        ? `<span style="margin-left:auto;min-width:18px;height:18px;border-radius:9px;padding:0 5px;font-size:11px;font-weight:600;display:grid;place-items:center;background:${this.c("unread")};color:${this.c("unread-foreground")}">${opts.unread}</span>`
        : opts.dot
          ? `<span style="margin-left:auto;width:8px;height:8px;border-radius:4px;background:${this.c("info")}"></span>`
          : "";
      return `<div style="display:flex;align-items:center;gap:12px;height:36px;padding:0 12px;border-radius:12px;${style}"><span style="color:${on ? this.c("primary-text") : this.c("foreground")}">${this.icon(icon)}</span><span>${text}</span>${badge}</div>`;
    };
    return `<div style="display:flex;align-items:center;gap:8px;height:36px;padding:0 12px;border-radius:99px;background:${this.c("surface-muted")};color:${this.c("muted-foreground")};margin-bottom:8px">${this.icon("search")}<span>Search</span><span style="margin-left:auto;font-size:12px;border:1px solid ${this.c("border")};border-radius:6px;padding:0 5px">⌘K</span></div>
${row("home", "Chat")}${row("folder", "Projects")}${row("checklist", "Tasks", { dot: true })}${row("settings", "Settings")}
<div style="height:1px;background:${this.c("border-strong")};margin:10px 4px"></div>
<div style="font-size:13px;color:${this.c("muted-foreground")};padding:4px 12px">Topics</div>
${row("tag", "Trip planning")}${row("tag", "Weekly report", { unread: 3 })}${row("tag", "Garden notes")}
<div style="padding:6px 12px;color:${this.c("subtle-foreground")}"># Archived notes</div>`;
  }

  private badge(text: string, family: "info" | "warning" | "success" | "destructive") {
    return `<span style="font-size:13px;font-weight:500;height:22px;display:inline-flex;align-items:center;padding:0 9px;border-radius:99px;background:${this.c(`${family}-bg`)};color:${this.c(`${family}-fg`)}">${text}</span>`;
  }

  private button(
    text: string,
    kind: "primary" | "outline" | "ghost" | "secondary" | "destructive",
  ) {
    const style = {
      primary: `background:${this.c("primary")};color:${this.c("primary-foreground")};border:1px solid transparent`,
      // The kit's outline Button: the page and a hairline in light; in dark the field edge, and its fill at 30%.
      outline: this.dark
        ? `background:${css({ ...(this.t.colors.input ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.3 })};color:${this.c("foreground")};border:1px solid ${this.c("input")}`
        : `background:${this.c("background")};color:${this.c("foreground")};border:1px solid ${this.c("border")}`,
      ghost: `color:${this.c("foreground")};border:1px solid transparent`,
      secondary: `background:${this.c("secondary")};color:${this.c("secondary-foreground")};border:1px solid transparent`,
      // The kit's destructive Button: a 10% tint in light, 20% in dark, where its label is `destructive-fg`.
      destructive: `background:${css({ ...(this.t.colors.destructive ?? { r: 0, g: 0, b: 0, a: 1 }), a: this.dark ? 0.2 : 0.1 })};color:${this.c(this.dark ? "destructive-fg" : "destructive")};border:1px solid transparent`,
    }[kind];
    return `<span style="height:32px;display:inline-flex;align-items:center;padding:0 14px;border-radius:10px;font-weight:500;${style}">${text}</span>`;
  }

  chat(): string {
    const recv = (t: string) =>
      `<div style="max-width:70%;padding:8px 12px;border-radius:16px;background:${this.c("surface-muted")}">${t}</div>`;
    const sent = (t: string) =>
      `<div style="max-width:70%;margin-left:auto;padding:8px 12px;border-radius:16px;background:${this.c("primary")};color:${this.c("primary-foreground")}">${t}</div>`;
    const link = `<span style="color:${this.c("primary-text")};text-decoration:underline">the timetable</span>`;
    const main = `<div style="height:48px;display:flex;align-items:center;gap:8px;padding:0 20px;border-bottom:1px solid ${this.c("border")}"><span style="font-size:15px;font-weight:500">Chat</span><span style="margin-left:auto;display:flex;gap:4px">${this.button("Tasks", "ghost")}<span style="width:32px;height:32px;border-radius:10px;display:grid;place-items:center;background:${this.c("muted")}">${this.icon("more_vert")}</span></span></div>
<div style="max-width:720px;margin:0 auto;padding:24px 20px;display:flex;flex-direction:column;gap:12px;font-size:16px;line-height:20px">
<div style="text-align:center;font-size:13px;color:${this.c("subtle-foreground")}">Today 08:12</div>
${sent("Can you plan Saturday in Kyoto? Trains in the morning, back by 9.")}
${recv(`The 9:20 train fits; ${link} has a later one too. Then Fushimi Inari before the crowds and lunch near Nishiki Market.`)}
<div style="background:${this.c("surface")};border:1px solid ${this.c("border")};border-radius:12px;padding:16px;font-size:14px"><div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">${this.badge("Needs approval", "warning")}<span style="color:${this.c("muted-foreground")}">Trip planning</span></div><div style="font-size:15px;font-weight:500;margin:6px 0 4px">Book the 9:20 train to Kyoto</div><div style="color:${this.c("muted-foreground")};margin-bottom:12px">Reserved seat, car 7 · ¥14,170</div><div style="display:flex;gap:8px">${this.button("Approve", "primary")}${this.button("Reject", "outline")}</div>
<div style="margin-top:12px;border-radius:8px;background:${this.c("surface-muted")};padding:8px 12px;font:13px/18px ui-monospace,Menlo,monospace;color:${this.c("surface-muted-foreground")}">kyoto.json · 3 legs · 2 stops</div></div>
<div style="display:flex;gap:8px">${this.badge("Running", "info")}${this.badge("Waiting", "warning")}${this.badge("Done", "success")}${this.badge("Failed", "destructive")}</div></div>
<div style="position:absolute;left:50%;bottom:24px;width:680px;margin-left:-340px;border:1px solid ${this.c("border")};background:${this.c("surface")};border-radius:16px;padding:12px 12px 12px 16px;display:flex;align-items:center;gap:8px;box-shadow:${this.shadow(10)}"><span style="color:${this.c("muted-foreground")};flex:1;font-size:16px">Message Rome</span><span style="width:32px;height:32px;border-radius:10px;display:grid;place-items:center;background:${this.c("primary")};color:${this.c("primary-foreground")}">${this.icon("arrow_upward")}</span></div>
<div style="position:absolute;top:44px;right:20px;width:220px;padding:4px;border-radius:12px;background:${this.c("surface-elevated")};box-shadow:${this.shadow(4)},0 0 0 1px ${css({ ...(this.t.colors.foreground ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.1 })}">
${[
  ["content_copy", "Copy link"],
  ["keep", "Pin chat"],
  ["settings", "Chat settings"],
]
  .map(
    ([i, t], n) =>
      `<div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;border-radius:8px;${n === 1 ? `background:${this.c("accent")};color:${this.c("accent-foreground")}` : ""}">${this.icon(i as Icon)}${t}</div>`,
  )
  .join("")}
<div style="height:1px;background:${this.c("border")};margin:4px 0"></div><div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;border-radius:8px;color:${this.c(this.dark ? "destructive-fg" : "destructive")}">${this.icon("delete")}Delete chat</div></div>
<div style="position:absolute;top:56px;left:96px;padding:4px 12px;border-radius:8px;background:${this.c("foreground")};color:${this.c("background")};font-size:13px">Open the task list</div>`;
    return this.frame(this.sidebar("Chat"), main);
  }

  settings(): string {
    const field = (label: string, value: string, hint?: string) =>
      `<div style="display:flex;flex-direction:column;gap:6px"><span>${label}</span><span style="height:32px;display:flex;align-items:center;padding:0 12px;border-radius:10px;border:1px solid ${this.c("input")}">${value}</span>${hint ? `<span style="font-size:13px;color:${this.c("muted-foreground")}">${hint}</span>` : ""}</div>`;
    const toggle = (on: boolean) =>
      `<span style="width:36px;height:20px;border-radius:10px;background:${on ? this.c("primary") : this.c("input")};position:relative;display:inline-block"><i style="position:absolute;top:2px;${on ? "right" : "left"}:2px;width:16px;height:16px;border-radius:8px;background:${this.c(this.dark ? (on ? "primary-foreground" : "foreground") : "background")}"></i></span>`;
    // The kit's SegmentedControl: a `muted` track, the picked segment on the page, raised in the dark.
    const seg = `<span style="display:inline-flex;padding:4px;border-radius:10px;background:${this.c("muted")}">${["System", "Light", "Dark"].map((t, i) => `<span style="padding:2px 10px;border-radius:8px;${i === (this.dark ? 2 : 1) ? `background:${this.c(this.dark ? "surface-elevated" : "background")};box-shadow:${this.shadow(1)}` : `color:${this.dark ? this.c("muted-foreground") : css({ ...(this.t.colors.foreground ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.6 })}`}">${t}</span>`).join("")}</span>`;
    const alert = (
      family: "info" | "warning" | "success" | "destructive",
      title: string,
      body: string,
    ) =>
      `<div style="border-radius:8px;padding:12px 16px;background:${this.c(`${family}-bg`)};border:1px solid ${this.c(`${family}-border`)};color:${this.c("foreground")}"><div style="font-weight:600;color:${this.c(`${family}-fg`)}">${title}</div><div>${body}</div></div>`;
    const row = (
      name: string,
      state: string,
      family: "info" | "warning" | "success" | "destructive",
      hover = false,
    ) =>
      `<div style="display:flex;align-items:center;gap:12px;height:44px;padding:0 12px;border-bottom:1px solid ${this.c("border")};${hover ? `background:${this.c("surface-hover")}` : ""}"><span style="flex:1">${name}</span>${this.badge(state, family)}</div>`;
    const main = `<div style="padding:28px 40px;max-width:860px">
<div style="font-size:18px;font-weight:500;line-height:24px">Settings</div>
<div style="display:flex;gap:20px;margin:16px 0 24px;border-bottom:1px solid ${this.c("border")}"><span style="padding:6px 0;border-bottom:2px solid ${this.c("foreground")}">General</span><span style="padding:6px 0;color:${css({ ...(this.t.colors.foreground ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.6 })}">Connections</span><span style="padding:6px 0;color:${css({ ...(this.t.colors.foreground ?? { r: 0, g: 0, b: 0, a: 1 }), a: 0.6 })}">Members</span></div>
<div style="font-size:15px;font-weight:500;margin-bottom:12px">Appearance</div>
<div style="display:flex;align-items:center;gap:12px;height:44px;border-bottom:1px solid ${this.c("border")}"><span style="flex:1">Mode</span>${seg}</div>
<div style="display:flex;align-items:center;gap:12px;height:44px;border-bottom:1px solid ${this.c("border")}"><span style="flex:1">Compact sidebar</span>${toggle(true)}</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:20px 0">${field("Instance name", "Home", "Shown in the sidebar and on your phone.")}${field("Time zone", "Asia/Tokyo")}</div>
<div style="display:flex;gap:8px;margin-bottom:24px">${this.button("Save", "primary")}${this.button("Cancel", "outline")}${this.button("Reset", "secondary")}${this.button("Ghost", "ghost")}${this.button("Delete", "destructive")}</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:24px">${alert("info", "Update ready", "Rome 1.4 installs on the next restart.")}${alert("warning", "Quota at 90%", "Model calls pause at the limit.")}${alert("success", "Connected", "Calendar syncs every 5 minutes.")}${alert("destructive", "Sync failed", "The token expired. Connect again.")}</div>
<div style="border:1px solid ${this.c("border")};border-radius:12px;overflow:hidden;background:${this.c("surface")}"><div style="display:flex;height:36px;align-items:center;padding:0 12px;background:${this.c("surface-muted")};color:${this.c("muted-foreground")};font-size:13px">Connection</div>${row("Calendar", "Connected", "success", true)}${row("Mail", "Needs sign-in", "warning")}${row("Drive", "Syncing", "info")}</div></div>`;
    const dialog = `<div style="position:absolute;inset:0;background:${this.c("overlay")};display:grid;place-items:center"><div style="width:440px;border-radius:16px;background:${this.c("surface")};border:1px solid ${this.c("border")};box-shadow:${this.shadow(25)};padding:24px"><div style="font-size:18px;font-weight:500;line-height:24px">Disconnect Mail?</div><div style="color:${this.c("muted-foreground")};margin:8px 0 20px">Rome stops reading new mail. Drafts it wrote stay in your outbox.</div><div style="display:flex;justify-content:flex-end;gap:8px">${this.button("Cancel", "outline")}${this.button("Disconnect", "destructive")}</div></div></div>`;
    return this.frame(this.sidebar("Settings"), main, dialog);
  }
}
