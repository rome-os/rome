// The dashboard's parts, drawn from a theme's semantic tokens as the web kit
// (`packages/ui`) and the shell paint them: the sidebar and the chat list, the
// kit's buttons, badges, keys, segmented controls, switches and fields, and the
// dialog shell. Sizes follow the kit's control scale.

import {
  type Assets,
  type Colors,
  css,
  type Glyph,
  type Icon,
  type Mark,
  svgGlyph,
} from "./kit.ts";

/** One theme half: its colors by semantic name, and its shadow steps as CSS. */
export type WebTokens = { colors: Colors; shadows: Record<string, string> };

export type Tone = "info" | "success" | "warning" | "destructive";
export type ButtonKind = "primary" | "outline" | "ghost" | "secondary" | "destructive" | "link";

export class WebParts {
  protected readonly t: WebTokens;
  protected readonly a: Assets;
  protected readonly dark: boolean;

  constructor(tokens: WebTokens, assets: Assets, mode: "light" | "dark" = "light") {
    this.t = tokens;
    this.a = assets;
    this.dark = mode === "dark";
  }

  protected c(name: string): string {
    const v = this.t.colors[name];
    if (!v) throw new Error(`No web token ${name}`);
    return css(v);
  }

  /** A token at an alpha, as Tailwind's `bg-x/30` writes it. */
  protected fade(name: string, alpha: number): string {
    const v = this.t.colors[name];
    if (!v) throw new Error(`No web token ${name}`);
    return css({ ...v, a: v.a * alpha });
  }

  protected shadow(step: 1 | 4 | 10 | 25) {
    return this.t.shadows[`rome-shadow-${step}`] ?? "none";
  }

  protected icon(name: Icon, size = 16, style = "") {
    return svgGlyph(this.a.icons[name], size, style);
  }

  protected mark(name: Mark, size = 20) {
    return svgGlyph(this.a.marks[name] as Glyph, size);
  }

  /** The Rome mascot in the ink, as the logo and the agent's avatar draw it. */
  protected mascot(size: number) {
    const { figure, screen, eyes } = this.a.mascot;
    const fg = this.c("foreground");
    return `<svg width="${size}" height="${(size * 47.53) / 51}" viewBox="0 0 51 47.53" fill="none" aria-hidden="true" style="flex:none;display:block"><g fill="${fg}">${figure.map((d) => `<path d="${d}"/>`).join("")}<path d="${screen}" fill="${this.c("background")}" stroke="${fg}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>${eyes.map((d) => `<path d="${d}" stroke="${fg}" stroke-width="2" stroke-linejoin="round"/>`).join("")}</g></svg>`;
  }

  /** Apps' four-square glyph, which the drawable set lacks. */
  protected grid(size = 16) {
    const sq = (x: number, y: number) =>
      `<rect x="${x}" y="${y}" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/>`;
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="flex:none;display:block" aria-hidden="true">${sq(3, 3)}${sq(13.5, 3)}${sq(3, 13.5)}${sq(13.5, 13.5)}</svg>`;
  }

  // ─── Page frame ─────────────────────────────────────────────────────────────

  /** The page: the sidebar, an optional second column, the main area, and what floats over them. */
  protected frame(
    nav: string,
    main: string,
    opts: { column?: string; overlay?: string; mainBg?: string } = {},
  ) {
    const column = opts.column
      ? `<section style="width:256px;flex:none;position:relative;display:flex;flex-direction:column;border-left:1px solid ${this.c("border")};border-right:1px solid ${this.c("border")};background:${this.c("background")}">${opts.column}</section>`
      : "";
    return `<div class="screen" style="display:flex;background:${this.c("background")};color:${this.c("foreground")};font-family:'Funnel Sans',ui-sans-serif,system-ui,sans-serif;font-size:14px">
<aside style="width:192px;flex:none;position:relative;display:flex;flex-direction:column;padding:0 8px;background:${this.c("background")};${opts.column ? "" : `border-right:1px solid ${this.c("border")}`}">${this.sidebar(nav)}</aside>${column}
<main style="flex:1;min-width:0;position:relative;overflow:hidden;background:${opts.mainBg ?? this.c("chat-canvas")}">${main}</main>${opts.overlay ?? ""}</div>`;
  }

  /** The sidebar's active row: a card, lifted to `surface-hover` in the dark. */
  protected active() {
    return `background:${this.c(this.dark ? "surface-hover" : "surface")};box-shadow:${this.shadow(4)},0 0 0 1px ${this.fade("border", 0.7)}`;
  }

  /** A sidebar or chat-list row. */
  protected navRow(
    lead: string,
    text: string,
    opts: { on?: boolean; end?: string; muted?: boolean; indent?: number } = {},
  ) {
    return `<div style="display:flex;align-items:center;gap:12px;height:36px;padding:0 12px 0 ${12 + (opts.indent ?? 0)}px;border-radius:12px;margin-bottom:2px;${opts.on ? this.active() : ""}">${lead ? `<span style="color:${opts.on ? this.c("primary-text") : this.c("foreground")};display:grid">${lead}</span>` : ""}<span style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${opts.muted ? `color:${this.c("subtle-foreground")}` : ""}">${text}</span>${opts.end ?? ""}</div>`;
  }

  /** An app's fallback tile: its initial on the muted surface. */
  protected appTile(letter: string, size: number, radius: number) {
    return `<span style="width:${size}px;height:${size}px;border-radius:${radius}px;flex:none;display:grid;place-items:center;background:${this.c("surface-muted")};color:${this.c("muted-foreground")};font-size:${Math.min(Math.round(size * 0.6), 18)}px;font-weight:${size > 20 ? 500 : 600};line-height:1">${letter}</span>`;
  }

  protected sidebar(selected: string) {
    const dot = `<span style="width:8px;height:8px;border-radius:4px;background:${this.c("info")}"></span>`;
    return `<div style="height:56px;display:flex;align-items:center;gap:6px;padding:0 10px">${this.mascot(20)}<span style="font-weight:500">Rome</span></div>
<div style="display:flex;align-items:center;gap:10px;height:36px;padding:0 12px;border-radius:99px;background:${this.c("surface-muted")};color:${this.c("muted-foreground")};margin-bottom:10px">${this.icon("search")}<span style="flex:1">Search</span><span style="border-left:1px solid ${this.c("border")};padding-left:10px;font-size:13px">⌘K</span></div>
${this.navRow(this.grid(), "Apps", { on: selected === "Apps" })}${this.navRow(this.icon("chat_bubble"), "Chat", { on: selected === "Chat" })}${this.navRow(this.icon("folder"), "Projects", { on: selected === "Projects" })}
<div style="height:1px;background:${this.c("border")};margin:4px 0 6px"></div>
${this.navRow(this.appTile("I", 16, 4), "Issue Triage", { end: dot })}${this.navRow(this.appTile("F", 16, 4), "Fitness Tracker", { end: dot })}
<div style="flex:1"></div><div style="height:1px;background:${this.c("border")};margin:0 4px"></div>
<div style="display:flex;align-items:center;justify-content:space-between;padding:12px 0">${this.initial("A", 32)}<span style="width:28px;height:28px;display:grid;place-items:center;color:${this.c("subtle-foreground")};font-size:16px">«</span></div>`;
  }

  /** A person's initial on the accent, faint, with a hairline. */
  protected initial(letter: string, size: number) {
    return `<span style="width:${size}px;height:${size}px;border-radius:50%;flex:none;display:grid;place-items:center;background:${this.fade("primary", 0.15)};color:${this.c("primary-text")};box-shadow:inset 0 0 0 1px ${this.c("border")}">${letter}</span>`;
  }

  /** The chat list beside the sidebar: the mode toggle, New chat, and the chats grouped by project. */
  protected chatList(selected?: string) {
    const sub = this.c("subtle-foreground");
    const folder = (name: string, where: Icon) =>
      `<div style="display:flex;align-items:center;gap:12px;height:36px;padding:0 12px"><span style="color:${sub}">${this.icon("folder")}</span><span>${name}</span><span style="color:${sub}">${this.icon(where, 14)}</span></div>`;
    const thread = (name: string, end = "") => {
      const on = name === selected;
      return `<div style="position:relative;margin-left:20px;padding-left:4px;border-left:1px solid ${this.c("border")}">${on ? `<i style="position:absolute;left:-2px;top:9px;width:3px;height:18px;border-radius:2px;background:${this.c("muted-foreground")}"></i>` : ""}${this.navRow("", name, { on, end })}</div>`;
    };
    const check = `<span style="color:${this.c("success")}">${this.icon("check", 16)}</span>`;
    const running = `<span style="width:14px;height:14px;border-radius:50%;border:2px solid ${this.fade("running", 0.25)};border-top-color:${this.c("running")}"></span>`;
    // The mode toggle's thumb: the page in light, the ink at 20% in the dark.
    const thumb = this.dark ? this.fade("foreground", 0.2) : this.c("background");
    const toggle = `<span style="display:flex;padding:3px;border-radius:10px;background:${this.c("muted")}"><span style="width:34px;height:22px;border-radius:8px;display:grid;place-items:center;background:${thumb};box-shadow:${this.dark ? "none" : this.shadow(1)}">${this.icon("chat_bubble", 15)}</span><span style="position:relative;width:34px;height:22px;display:grid;place-items:center;color:${this.dark ? this.c("muted-foreground") : this.fade("foreground", 0.6)}">${this.mascot(15)}<i style="position:absolute;right:6px;top:2px;width:6px;height:6px;border-radius:3px;background:${this.c("destructive")}"></i></span></span>`;
    return `<div style="height:56px;display:flex;align-items:center;gap:8px;padding:0 12px">${toggle}<span style="flex:1"></span><span style="color:${sub}">${this.icon("more_vert", 16, "transform:rotate(90deg)")}</span><span style="color:${sub};width:16px;height:14px;border:1.5px solid currentColor;border-radius:3px"></span></div>
<div style="padding:0 8px">${this.navRow(`<span style="color:${sub}">${this.icon("add")}</span>`, "New chat", { end: this.kbd("⌘ ⇧ O") })}</div>
<div style="height:36px;display:flex;align-items:flex-end;padding:0 20px 4px;font-size:13px;color:${sub}">Projects</div>
<div style="padding:0 8px">${folder("default", "cloud")}${thread("Plan Saturday in Kyoto")}${thread("Turn a long video into notes")}${thread("Make room for a daily walk", running)}${thread("Have the market recap ready")}<div style="margin-left:20px;padding:6px 0 6px 16px;border-left:1px solid ${this.c("border")};font-size:13px;color:${sub}">Load 5 more</div>
${folder("website-redesign", "cloud")}${thread("Draft the launch email", check)}${folder("rome", "laptop_mac")}${thread("Fix the flaky end-to-end test")}</div>
<div style="flex:1"></div><div style="padding:0 8px 8px"><div style="display:flex;align-items:center;gap:10px;border-radius:12px;padding:8px 8px 8px 12px;${this.active()}"><span style="color:${this.c("brand")}">${this.icon("auto_awesome", 14)}</span><span style="flex:1;font-weight:500;line-height:1.3">Meet your proactive agent</span>${this.button("Upgrade", "primary", { sm: true })}</div></div>`;
  }

  // ─── Kit ────────────────────────────────────────────────────────────────────

  protected button(
    text: string,
    kind: ButtonKind,
    opts: { sm?: boolean; icon?: Icon; muted?: boolean; disabled?: boolean } = {},
  ) {
    const style = {
      primary: `background:${this.c("primary")};color:${this.c("primary-foreground")};border:1px solid transparent`,
      // The page and a hairline in light; in dark the field edge, and its fill at 30%.
      outline: this.dark
        ? `background:${this.fade("input", 0.3)};color:${this.c(opts.muted ? "muted-foreground" : "foreground")};border:1px solid ${this.c("input")}`
        : `background:${this.c("background")};color:${this.c(opts.muted ? "muted-foreground" : "foreground")};border:1px solid ${this.c("border")}`,
      ghost: `color:${this.c(opts.muted ? "muted-foreground" : "foreground")};border:1px solid transparent`,
      secondary: `background:${this.c("secondary")};color:${this.c("secondary-foreground")};border:1px solid transparent`,
      // A 10% tint of the hue; its label `destructive-fg` in the dark.
      destructive: `background:${this.fade("destructive", this.dark ? 0.2 : 0.1)};color:${this.c(this.dark ? "destructive-fg" : "destructive")};border:1px solid transparent`,
      link: `color:${this.c("primary-text")};border:1px solid transparent`,
    }[kind];
    const h = opts.sm ? 28 : 32;
    return `<span style="height:${h}px;flex:none;display:inline-flex;align-items:center;gap:6px;padding:0 ${opts.sm ? 10 : 14}px;border-radius:${opts.sm ? 8 : 10}px;font-weight:500;white-space:nowrap;${opts.disabled ? "opacity:.5;" : ""}${style}">${opts.icon ? this.icon(opts.icon, opts.sm ? 14 : 16) : ""}${text}</span>`;
  }

  protected badge(text: string, tone: Tone | "muted" | "default", dot = false) {
    const [bg, fg] =
      tone === "muted"
        ? ["surface-muted", "muted-foreground"]
        : tone === "default"
          ? ["surface-muted", "foreground"]
          : [`${tone}-bg`, `${tone}-fg`];
    return `<span style="font-size:13px;font-weight:500;height:22px;flex:none;display:inline-flex;align-items:center;gap:6px;padding:0 9px;border-radius:99px;white-space:nowrap;background:${this.c(bg)};color:${this.c(fg)}">${dot ? `<i style="width:6px;height:6px;border-radius:3px;background:${this.c(tone)}"></i>` : ""}${text}</span>`;
  }

  /** The kit's Kbd: a muted square key. */
  protected kbd(text: string) {
    return `<span style="height:22px;flex:none;display:inline-flex;align-items:center;padding:0 7px;border-radius:8px;border:1px solid ${this.c("border")};background:${this.c("surface-muted")};color:${this.c("muted-foreground")};font-size:12px;white-space:nowrap">${text}</span>`;
  }

  /** The kit's SegmentedControl: a `muted` track, the picked segment on the page, raised in the dark. */
  protected seg(items: string[], picked: number, opts: { h?: number; icons?: Icon[] } = {}) {
    const h = opts.h ?? 28;
    return `<span style="display:inline-flex;padding:3px;border-radius:10px;background:${this.c("muted")}">${items
      .map(
        (t, i) =>
          `<span style="height:${h - 6}px;display:inline-flex;align-items:center;gap:8px;padding:0 12px;border-radius:8px;${i === picked ? `background:${this.c(this.dark ? "surface-elevated" : "background")};color:${this.c("foreground")};box-shadow:${this.shadow(1)}` : `color:${this.dark ? this.c("muted-foreground") : this.fade("foreground", 0.6)}`}">${opts.icons?.[i] ? this.icon(opts.icons[i] as Icon, 15) : ""}${t}</span>`,
      )
      .join("")}</span>`;
  }

  /** The kit's Switch: `primary` on, `input` off; the thumb the page, or in the dark the ink. */
  protected toggle(on: boolean) {
    const track = on ? this.c("primary") : this.dark ? this.fade("input", 0.8) : this.c("input");
    const thumb = this.dark
      ? this.c(on ? "primary-foreground" : "foreground")
      : this.c("background");
    return `<span style="width:32px;height:18px;border-radius:9px;background:${track};position:relative;display:inline-block;flex:none"><i style="position:absolute;top:1px;${on ? "right" : "left"}:1px;width:16px;height:16px;border-radius:8px;background:${thumb};box-shadow:${this.shadow(1)}"></i></span>`;
  }

  /** The kit's Input: the field edge on the page, its fill at 30% in the dark. */
  protected field(
    text: string,
    opts: { w?: string; icon?: Icon; placeholder?: boolean; h?: number } = {},
  ) {
    return `<span style="height:${opts.h ?? 32}px;${opts.w ? `width:${opts.w};` : ""}flex:none;display:flex;align-items:center;gap:8px;padding:0 12px;border-radius:10px;border:1px solid ${this.c("input")};background:${this.dark ? this.fade("input", 0.3) : "transparent"};color:${this.c(opts.placeholder ? "muted-foreground" : "foreground")}">${opts.icon ? `<span style="color:${this.c("subtle-foreground")}">${this.icon(opts.icon, 15)}</span>` : ""}<span style="flex:1;white-space:nowrap;overflow:hidden">${text}</span></span>`;
  }

  /** The kit's Select trigger. */
  protected select(text: string, w?: string) {
    return `<span style="height:32px;${w ? `width:${w};` : ""}flex:none;display:flex;align-items:center;gap:8px;padding:0 10px 0 14px;border-radius:10px;border:1px solid ${this.c("input")};background:${this.dark ? this.fade("input", 0.3) : "transparent"}"><span style="flex:1;white-space:nowrap">${text}</span><span style="color:${this.c("muted-foreground")}">${this.icon("keyboard_arrow_down", 16)}</span></span>`;
  }

  /** A dimmed, blurred page under a modal. */
  protected overlay(inner: string, place = "display:grid;place-items:center") {
    const dim = this.dark ? this.c("overlay") : this.fade("foreground", 0.35);
    return `<div style="position:absolute;inset:0;background:${dim};backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);${place};z-index:20">${inner}</div>`;
  }

  /** The kit's dialog panel. */
  protected panel(inner: string, style: string) {
    return `<div style="border-radius:16px;border:1px solid ${this.c("border")};background:${this.c("surface")};box-shadow:${this.shadow(25)},0 0 0 1px rgb(0 0 0 / .05);overflow:hidden;${style}">${inner}</div>`;
  }

  /** A page's title row with its actions. */
  protected pageHead(title: string, actions = "") {
    return `<div style="display:flex;align-items:center;gap:12px;margin-bottom:24px"><span style="flex:1;font-size:18px;font-weight:500">${title}</span>${actions}</div>`;
  }

  /** A raised card on a page. */
  protected card(inner: string, style = "") {
    return `<div style="border-radius:12px;border:1px solid ${this.c("border")};background:${this.c("surface")};${style}">${inner}</div>`;
  }
}
