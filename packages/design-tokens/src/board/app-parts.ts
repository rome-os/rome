// The parts the iOS and Android screens are built from: system chrome, the
// chat header and composer, bubbles, cards, grouped lists, tabs and marks. One
// native color set paints both platforms; the parts differ where the two apps
// do. Glyphs are Material Symbols on both, where iOS draws SF Symbols.

import { css, type Assets, type Colors, type Icon, type Mark, type Mode, svgGlyph } from "./kit.ts";

import type { Platform } from "../tokens.ts";

/** A task's state, as its status mark draws it. */
export type TaskState = "needs" | "running" | "done" | "failed" | "later";

export class AppParts {
  protected readonly c: Colors;
  protected readonly mode: Mode;
  protected readonly os: Platform;
  protected readonly a: Assets;
  /** Whether a screen draws the status bar and home indicator: off for a page drawn inside another. */
  showChrome = true;

  constructor(colors: Colors, mode: Mode, os: Platform, assets: Assets) {
    this.c = colors;
    this.mode = mode;
    this.os = os;
    this.a = assets;
  }

  protected get ios() {
    return this.os === "ios";
  }

  /** A color by token name. A draft may supply a part's own name (`avatar`, `drawer-board`), else `fallback`. */
  protected col(name: string, fallback?: string): string {
    const v = this.c[name] ?? (fallback ? this.c[fallback] : undefined);
    if (!v) throw new Error(`No native color ${name}`);
    return css(v);
  }

  /** A token at another alpha, as the apps' `.opacity()` and `.copy(alpha)` do. */
  protected fade(name: string, alpha: number): string {
    const v = this.c[name];
    if (!v) throw new Error(`No native color ${name}`);
    return css({ ...v, a: v.a * alpha });
  }

  protected icon(name: Icon, size = 24, style = "") {
    return svgGlyph(this.a.icons[name], size, style);
  }

  protected mark(name: Mark, size = 18) {
    return svgGlyph(this.a.marks[name], size);
  }

  protected get font() {
    return this.ios
      ? `-apple-system, 'SF Pro Text', 'Helvetica Neue', 'PingFang SC', sans-serif`
      : `Roboto, 'Google Sans', 'Noto Sans', 'Noto Sans SC', sans-serif`;
  }

  // ─── Device ─────────────────────────────────────────────────────────────────

  protected statusBar(ink = this.col("fg")) {
    return this.ios
      ? `<div style="position:absolute;top:0;left:0;right:0;height:50px;display:flex;align-items:center;justify-content:space-between;padding:0 32px 0 44px;font-weight:600;font-size:16px;z-index:9;color:${ink}"><span>9:41</span><span style="position:absolute;left:50%;top:11px;width:122px;height:36px;margin-left:-61px;border-radius:20px;background:#000"></span><span style="display:flex;gap:5px"><i style="width:18px;height:11px;border-radius:3px;background:${ink};display:block"></i><i style="width:25px;height:12px;border-radius:4px;border:1.5px solid ${ink};display:block"></i></span></div>`
      : `<div style="position:absolute;top:0;left:0;right:0;height:36px;display:flex;align-items:center;justify-content:space-between;padding:0 22px;font-size:13px;font-weight:500;z-index:9;color:${ink}"><span>9:41</span><span style="display:flex;gap:5px">${'<i style="width:13px;height:11px;border-radius:2px;background:currentColor;opacity:.85;display:block"></i>'.repeat(3)}</span></div>`;
  }

  /** Where content starts below the status bar. */
  protected top() {
    return this.ios ? 54 : 40;
  }

  protected homeBar(ink = this.col("fg")) {
    const w = this.ios ? 134 : 108;
    return `<div style="position:absolute;left:50%;bottom:8px;width:${w}px;margin-left:-${w / 2}px;height:5px;border-radius:3px;background:${ink};opacity:.6;z-index:9"></div>`;
  }

  /** A whole screen on `page`, with the status bar and the home indicator. */
  protected screen(inner: string, page: string) {
    const chrome = this.showChrome;
    return `<div class="screen" style="background:${page};color:${this.col("fg")};font-family:${this.font}">${chrome ? this.statusBar() : ""}${inner}${chrome ? this.homeBar() : ""}</div>`;
  }

  /**
   * An iOS page sheet: the screen behind it drops back into the black frame,
   * and the sheet starts below the status bar with its top corners rounded.
   */
  protected iosSheet(inner: string, page = this.col("secondary-page")) {
    return `<div class="screen" style="background:#000;color:${this.col("fg")};font-family:${this.font}">${this.statusBar("#fff")}<div style="position:absolute;top:62px;left:0;right:0;bottom:0;background:${page};border-radius:38px 38px 0 0;overflow:hidden">${inner}</div>${this.homeBar()}</div>`;
  }

  // ─── Floating controls ──────────────────────────────────────────────────────

  /** A control floating over the page: Android's glass token, or iOS's system material over the page. */
  protected glass(radius: number) {
    if (!this.ios)
      return `background:${this.col("glass")};border:0.5px solid ${this.col("glass-edge")};box-shadow:0 2px 6px ${this.col("soft-shadow")};border-radius:${radius}px`;
    return `background:${this.fade("elevated", 0.72)};backdrop-filter:blur(18px) saturate(1.6);-webkit-backdrop-filter:blur(18px) saturate(1.6);border:0.5px solid ${this.col("hair")};box-shadow:0 4px 14px ${this.col("soft-shadow")};border-radius:${radius}px`;
  }

  protected edge() {
    return this.ios ? this.col("hair") : this.col("glass-edge");
  }

  /** A round glass button holding one glyph. */
  protected roundButton(
    icon: Icon,
    size = 44,
    opts: { dot?: boolean; glyph?: number; flip?: boolean } = {},
  ) {
    return `<span style="position:relative;width:${size}px;height:${size}px;display:grid;place-items:center;flex:none;${this.glass(size / 2)}">${this.icon(icon, opts.glyph ?? Math.round(size * 0.48), opts.flip ? "transform:scaleX(-1)" : "")}${opts.dot ? this.dot(size * 0.62, size * 0.14) : ""}</span>`;
  }

  /** The brand dot on a button: something waits behind it. */
  protected dot(left: number, top: number, size = 9) {
    return `<i style="position:absolute;left:${left}px;top:${top}px;width:${size}px;height:${size}px;border-radius:50%;background:${this.col("brand")}"></i>`;
  }

  // ─── The agent ──────────────────────────────────────────────────────────────

  protected mascot(size: number) {
    const { figure, screen, eyes } = this.a.mascot;
    const fg = this.col("fg");
    return `<svg width="${size}" height="${(size * 47.53) / 51}" viewBox="0 0 51 47.53" fill="none" aria-hidden="true"><g fill="${fg}">${figure.map((d) => `<path d="${d}"/>`).join("")}<path d="${screen}" fill="${this.col("bg")}" stroke="${fg}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>${eyes.map((d) => `<path d="${d}" stroke="${fg}" stroke-width="2" stroke-linejoin="round"/>`).join("")}</g></svg>`;
  }

  /** The agent's avatar: the mascot on a raised disc. */
  protected avatar(size: number) {
    return `<div style="width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;flex:none;background:${this.col("avatar", "elevated")};border:0.5px solid ${this.edge()};box-shadow:0 2px 8px ${this.col("avatar-shadow")}">${this.mascot((size * 28) / 50)}</div>`;
  }

  /** A person's initial on the accent, faint: the account row's avatar. */
  protected initial(letter: string, size: number) {
    return `<span style="width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;flex:none;background:${this.col("primary-soft")};color:${this.col("primary-text")};font-weight:700;font-size:${Math.round(size * 0.4)}px">${letter}</span>`;
  }

  protected capsule(text: string, color: string) {
    return `<div style="background:${this.col("avatar", "elevated")};border:0.5px solid ${this.edge()};box-shadow:0 1px 3px ${this.col("avatar-shadow")};border-radius:99px;padding:3px 10px;font-size:13px;font-weight:500;color:${color};white-space:nowrap">${text}</div>`;
  }

  // ─── Chat ───────────────────────────────────────────────────────────────────

  /**
   * The chat header: the drawer button, the agent's avatar with its name tag
   * and status, and the tasks and more buttons, over a fade of the page. iOS
   * marks the drawer and tasks buttons with the brand dot when something waits.
   */
  protected header(status?: string) {
    const page = this.c.bg;
    const fade = page
      ? `linear-gradient(${[0.98, 0.93, 0.6, 0].map((a, i) => `${css({ ...page, a })} ${[0, 50, 75, 100][i]}%`).join(", ")})`
      : "";
    const more = this.ios
      ? this.icon("more_vert", 22, "transform:rotate(90deg)")
      : this.icon("more_vert", 22);
    return `<div style="position:absolute;top:${this.top()}px;left:0;right:0;padding:6px 12px 26px;background:${fade};display:flex;align-items:flex-start;z-index:3">
<div style="width:96px;padding-top:10px">${this.roundButton("menu", 46, { dot: this.ios, glyph: 22 })}</div>
<div style="flex:1;display:flex;flex-direction:column;align-items:center">${this.avatar(52)}<div style="margin-top:-8px">${this.capsule("Rome", this.col("fg"))}</div>${status ? `<div style="margin-top:4px">${this.capsule(status, this.col("sub"))}</div>` : ""}</div>
<div style="width:96px;padding-top:10px;display:flex;justify-content:flex-end"><div style="position:relative;display:flex;${this.glass(23)}"><span style="width:46px;height:46px;display:grid;place-items:center">${this.icon("checklist", 22)}</span><span style="width:46px;height:46px;display:grid;place-items:center">${more}</span>${this.ios ? this.dot(28, 9, 8) : ""}</div></div>
</div>`;
  }

  /** A message bubble: the guardian's on `primary`, the agent's on `bubble`. A reply carries the line it quotes. */
  protected bubble(text: string, opts: { mine?: boolean; quote?: string; size?: number } = {}) {
    const mine = opts.mine ?? false;
    const r = 20;
    const style = mine
      ? `background:${this.col("primary")};color:${this.col("on-primary")};margin-left:auto`
      : `background:${this.col("bubble")};color:${this.col("fg")}`;
    const quote = opts.quote
      ? `<div style="display:flex;align-items:center;gap:6px;font-size:14px;margin-bottom:4px;color:${mine ? this.fade("on-primary", 0.8) : this.col("sub")};white-space:nowrap;overflow:hidden">${this.icon("reply", 16)}<span style="overflow:hidden;text-overflow:ellipsis">${opts.quote}</span></div>`
      : "";
    return `<div style="max-width:78%;width:fit-content;padding:10px 16px;border-radius:${r}px;font-size:${opts.size ?? 17}px;line-height:1.32;${style}">${quote}${text}</div>`;
  }

  /** A note under a message: where it came from. */
  protected caption(text: string) {
    return `<div style="font-size:13px;color:${this.col("sub")};margin:-4px 0 2px 12px">${text}</div>`;
  }

  protected stamp(text: string) {
    return `<div style="text-align:center;font-size:13px;font-weight:500;color:${this.col("sub")};padding:4px 0">${text}</div>`;
  }

  /** A raised card in the transcript. */
  protected card(inner: string, opts: { pad?: string; waits?: boolean } = {}) {
    const ring = opts.waits ? `0 0 0 1.5px ${this.col("warn-ring")},` : "";
    return `<div style="background:${this.col("elevated")};border:0.5px solid ${this.col("hair")};border-radius:22px;padding:${opts.pad ?? "16px 18px"};box-shadow:${ring}0 4px 14px ${this.col("card-shadow")};color:${this.col("fg")}">${inner}</div>`;
  }

  /** The composer floating at the foot of a chat. */
  protected composer() {
    return `<div style="position:absolute;left:16px;right:16px;bottom:28px;height:52px;display:flex;align-items:center;gap:14px;padding:0 8px 0 18px;z-index:4;${this.glass(26)}">
<span style="color:${this.col("sub")}">${this.icon("add", 26)}</span><span style="flex:1;color:${this.col(this.ios ? "faint" : "outline")};font-size:17px">Message</span><span style="padding:8px;color:${this.col("sub")}">${this.icon("mic", 22)}</span></div>`;
  }

  /** A pill-shaped button. */
  protected pill(
    text: string,
    kind: "primary" | "fill" | "danger" | "brand" | "quiet",
    grow = false,
  ) {
    const style = {
      primary: `background:${this.col("primary")};color:${this.col("on-primary")}`,
      fill: `background:${this.col("fill")};color:${this.col("fg")}`,
      danger: `background:${this.col("danger-soft")};color:${this.col("destructive-text")}`,
      brand: `background:${this.col("primary-soft")};color:${this.col("primary-text")}`,
      quiet: `color:${this.col("sub")}`,
    }[kind];
    return `<span style="${grow ? "flex:1;" : ""}text-align:center;padding:9px 22px;border-radius:99px;font-size:16px;font-weight:600;white-space:nowrap;${style}">${text}</span>`;
  }

  // ─── Status ─────────────────────────────────────────────────────────────────

  /** A running ring: the hue's arc over its faint track. */
  protected spinner(size: number, color: string, track = 0.22) {
    const r = size / 2 - 1.6;
    const len = 2 * Math.PI * r;
    return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="flex:none;display:block" aria-hidden="true"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-opacity="${track}" stroke-width="2.4"/><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${len * 0.3} ${len}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
  }

  /** A task's status mark, the same in the task list and on its links. */
  protected taskMark(state: TaskState, size = 24) {
    if (state === "running") return this.spinner(size - 2, this.col("running"));
    const [icon, color]: [Icon, string] = {
      needs: ["error", "warning"] as [Icon, string],
      done: ["check_circle_outline", "success"] as [Icon, string],
      failed: ["cancel", "destructive"] as [Icon, string],
      later: ["schedule", "sub"] as [Icon, string],
    }[state];
    return `<span style="color:${this.col(color)};display:grid;place-items:center;width:${size}px;height:${size}px;flex:none">${this.icon(icon, size)}</span>`;
  }

  /** A switch, iOS's or Material's. */
  protected toggle(on: boolean) {
    return this.ios
      ? `<span style="width:51px;height:31px;border-radius:16px;background:${on ? this.col("primary") : this.col("fill-strong")};position:relative;flex:none"><i style="position:absolute;top:2px;${on ? "right" : "left"}:2px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 2px 4px rgb(0 0 0 / .2)"></i></span>`
      : `<span style="width:52px;height:32px;border-radius:16px;background:${on ? this.col("primary") : this.col("fill")};border:2px solid ${on ? this.col("primary") : this.col("outline")};position:relative;flex:none;box-sizing:border-box"><i style="position:absolute;top:${on ? 4 : 6}px;${on ? "right:4px" : "left:6px"};width:${on ? 20 : 16}px;height:${on ? 20 : 16}px;border-radius:50%;background:${on ? this.col("on-primary") : this.col("outline")}"></i></span>`;
  }

  // ─── Second-level pages ─────────────────────────────────────────────────────

  /** A section's heading over a grouped card. */
  protected sectionHead(text: string, end = "") {
    return `<div style="display:flex;align-items:center;color:${this.col("sub")};padding:22px ${this.ios ? 16 : 20}px 8px;font-size:${this.ios ? 14 : 15}px;font-weight:${this.ios ? 600 : 500}"><span style="flex:1">${text}</span>${end}</div>`;
  }

  /** Rows in one card, split by hairlines from where their text starts. */
  protected group(rows: string[], inset = 56, fill = "secondary-card") {
    const rule = `<div style="height:0.5px;background:${this.col("hair")};margin-left:${inset}px"></div>`;
    return `<div style="background:${this.col(fill)};border-radius:${this.ios ? 18 : 24}px;overflow:hidden;${this.ios ? `border:0.5px solid ${this.col("hair")}` : ""}">${rows.join(rule)}</div>`;
  }

  /** A settings row: its glyph, its title and line, and what sits at its end. */
  protected row(lead: string, title: string, end = "", line?: string, lineColor = "sub") {
    return `<div style="display:flex;align-items:center;gap:16px;padding:${line ? 12 : 15}px 18px;min-height:58px"><span style="width:24px;display:grid;place-items:center;flex:none">${lead}</span><span style="flex:1;min-width:0;font-size:17px">${title}${line ? `<div style="font-size:14px;color:${this.col(lineColor)};margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${line}</div>` : ""}</span>${end}</div>`;
  }

  protected chevron() {
    return `<span style="color:${this.col("sub")}">${this.icon("chevron_right", 22)}</span>`;
  }

  protected value(text: string, icon: Icon = "chevron_right") {
    return `<span style="color:${this.col("sub")};font-size:17px;white-space:nowrap">${text}</span><span style="color:${this.col("sub")}">${this.icon(icon, 20)}</span>`;
  }

  /**
   * A second-level page's bar: iOS's centered title between glass buttons
   * (back on the left, close on the right), Android's top app bar with its one
   * leading button.
   */
  protected bar(title: string, button: "back" | "close") {
    if (this.ios) {
      const back =
        button === "back" ? this.roundButton("chevron_right", 46, { glyph: 24, flip: true }) : "";
      const close = button === "close" ? this.roundButton("close", 46, { glyph: 22 }) : "";
      return `<div style="height:76px;display:flex;align-items:center;justify-content:space-between;padding:0 16px"><span style="width:46px">${back}</span><span style="font-size:18px;font-weight:600">${title}</span><span style="width:46px">${close}</span></div>`;
    }
    return `<div style="height:72px;display:flex;align-items:center;gap:8px;padding:0 6px"><span style="padding:12px">${this.icon(button === "back" ? "arrow_back" : "close")}</span><span style="font-size:24px">${title}</span></div>`;
  }

  /** The account card at the top of Settings. */
  protected account() {
    return `<div style="margin:0 16px;display:flex;align-items:center;gap:16px;padding:16px 18px;border-radius:${this.ios ? 20 : 24}px;background:${this.col("secondary-card")};${this.ios ? `border:0.5px solid ${this.col("hair")};box-shadow:0 4px 12px ${this.col("soft-shadow")}` : ""}">${this.initial("A", 46)}<span style="flex:1;min-width:0"><div style="font-size:19px;font-weight:600">Alex</div><div style="display:flex;align-items:center;gap:7px;color:${this.col("sub")};font-size:15px;margin-top:3px"><i style="width:7px;height:7px;border-radius:50%;background:${this.col("success")}"></i>v1.4.2 · home.example</div></span>${this.chevron()}</div>`;
  }

  /** A square tile holding a brand's initial, as a connection without its own mark. */
  protected letterTile(letter: string, size = 34) {
    return `<span style="width:${size}px;height:${size}px;border-radius:${size * 0.26}px;display:grid;place-items:center;flex:none;background:${this.col("elevated")};border:0.5px solid ${this.col("hair")};color:${this.col("sub")};font-size:${Math.round(size * 0.4)}px;font-weight:500">${letter}</span>`;
  }

  /** A square tile holding a glyph on `fill`. */
  protected tile(inner: string, size = 34, fill = "secondary-fill", color = "fg", radius = 9) {
    return `<span style="width:${size}px;height:${size}px;border-radius:${radius}px;display:grid;place-items:center;flex:none;background:${this.col(fill)};color:${this.col(color)}">${inner}</span>`;
  }

  /** The Agent page's head: the close button, the avatar and the agent's name. */
  protected agentHead() {
    const close = this.ios
      ? this.roundButton("close", 46, { glyph: 22 })
      : `<span style="padding:10px;display:block">${this.icon("close", 26)}</span>`;
    return `<div style="position:relative;padding-top:${this.top() + 6}px;display:flex;flex-direction:column;align-items:center"><div style="position:absolute;left:${this.ios ? 16 : 8}px;top:${this.top() + 10}px">${close}</div>${this.avatar(this.ios ? 96 : 100)}<div style="font-size:${this.ios ? 32 : 28}px;font-weight:${this.ios ? 700 : 500};margin:12px 0 ${this.ios ? 14 : 18}px">Rome</div></div>`;
  }

  /** The Agent page's Tasks and Outputs: iOS's segmented control, Android's primary tabs. */
  protected agentTabs(picked: 0 | 1) {
    const names = ["Tasks", "Outputs"];
    if (this.ios)
      return `<div style="margin:0 16px;display:flex;padding:3px;border-radius:99px;background:${this.col("secondary-fill")}">${names.map((t, i) => `<span style="flex:1;text-align:center;padding:7px 0;border-radius:99px;font-size:15px;font-weight:${i === picked ? 600 : 500};${i === picked ? `background:${this.col("segment-thumb")};box-shadow:0 2px 6px ${this.col("soft-shadow")}` : `color:${this.col("fg")}`}">${t}</span>`).join("")}</div>`;
    return `<div style="display:flex;border-bottom:1px solid ${this.fade("hair", 1)}">${names.map((t, i) => `<span style="flex:1;display:flex;justify-content:center"><span style="padding:12px 4px 10px;font-size:15px;font-weight:500;color:${this.col(i === picked ? "primary-text" : "sub")};border-bottom:3px solid ${i === picked ? this.col("primary") : "transparent"};border-radius:2px">${t}</span></span>`).join("")}</div>`;
  }
}
