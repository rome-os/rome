// The iOS and Android apps' main screens, drawn from one native color set. The
// two platforms share the colors and differ in their system chrome: type, bars,
// lists, switches, menus and sheets. Glyphs are Material Symbols on both; iOS
// draws SF Symbols. The content is made up.

import { css, type Assets, type Colors, type Icon, type Mode, PHONE } from "./kit.ts";

import type { Platform } from "../tokens.ts";

export class AppScreens {
  private readonly c: Colors;
  private readonly mode: Mode;
  private readonly os: Platform;
  private readonly a: Assets;

  constructor(colors: Colors, mode: Mode, os: Platform, assets: Assets) {
    this.c = colors;
    this.mode = mode;
    this.os = os;
    this.a = assets;
  }

  /** A color by token name. A draft may supply a part's own name (`avatar`, `drawer-board`), else `fallback`. */
  private col(name: string, fallback?: string): string {
    const v = this.c[name] ?? (fallback ? this.c[fallback] : undefined);
    if (!v) throw new Error(`No native color ${name}`);
    return css(v);
  }

  private icon(name: Icon, size = 24) {
    return `<svg class="ic" style="width:${size}px;height:${size}px" viewBox="0 0 960 960" aria-hidden="true">${this.a.icons[name]}</svg>`;
  }

  private get font() {
    return this.os === "ios"
      ? `-apple-system, 'SF Pro Text', 'Helvetica Neue', 'PingFang SC', sans-serif`
      : `Roboto, 'Google Sans', 'Noto Sans', 'Noto Sans SC', sans-serif`;
  }

  // ─── Chrome ─────────────────────────────────────────────────────────────────

  private statusBar() {
    const ink = this.col("fg");
    return this.os === "ios"
      ? `<div style="position:absolute;top:0;left:0;right:0;height:50px;display:flex;align-items:center;justify-content:space-between;padding:0 32px 0 44px;font-weight:600;font-size:16px;z-index:9;color:${ink}"><span>9:41</span><span style="position:absolute;left:50%;top:11px;width:122px;height:36px;margin-left:-61px;border-radius:20px;background:#000"></span><span style="display:flex;gap:5px"><i style="width:18px;height:11px;border-radius:3px;background:${ink};display:block"></i><i style="width:25px;height:12px;border-radius:4px;border:1.5px solid ${ink};display:block"></i></span></div>`
      : `<div style="position:absolute;top:0;left:0;right:0;height:36px;display:flex;align-items:center;justify-content:space-between;padding:0 22px;font-size:13px;font-weight:500;z-index:9;color:${ink}"><span>9:41</span><span style="display:flex;gap:5px">${'<i style="width:13px;height:11px;border-radius:2px;background:currentColor;opacity:.85;display:block"></i>'.repeat(3)}</span></div>`;
  }

  private top() {
    return this.os === "ios" ? 54 : 40;
  }

  private screen(inner: string, page: string) {
    const ink = this.col("fg");
    const home = this.os === "ios" ? 134 : 108;
    return `<div class="screen" style="background:${page};color:${ink};font-family:${this.font}">${this.statusBar()}${inner}<div style="position:absolute;left:50%;bottom:8px;width:${home}px;margin-left:-${home / 2}px;height:5px;border-radius:3px;background:${ink};opacity:.6;z-index:9"></div></div>`;
  }

  /** A control floating over the page: Android's glass token, or iOS's system material. */
  private glass(radius: number) {
    if (this.os === "android")
      return `background:${this.col("glass")};border:0.5px solid ${this.col("glass-edge")};box-shadow:0 2px 6px ${this.col("soft-shadow")};border-radius:${radius}px`;
    const veil = this.c.elevated;
    const v = veil
      ? `rgb(${[veil.r, veil.g, veil.b].map((x) => Math.round(x * 255)).join(" ")} / .72)`
      : "";
    return `background:${v};backdrop-filter:blur(18px) saturate(1.6);-webkit-backdrop-filter:blur(18px) saturate(1.6);border:0.5px solid ${this.col("hair")};box-shadow:0 4px 14px ${this.col("soft-shadow")};border-radius:${radius}px`;
  }

  private edge() {
    return this.os === "android" ? this.col("glass-edge") : this.col("hair");
  }

  private mascot(size: number) {
    const { figure, screen, eyes } = this.a.mascot;
    const fg = this.col("fg");
    return `<svg width="${size}" height="${(size * 47.53) / 51}" viewBox="0 0 51 47.53" fill="none" aria-hidden="true"><g fill="${fg}">${figure.map((d) => `<path d="${d}"/>`).join("")}<path d="${screen}" fill="${this.col("bg")}" stroke="${fg}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>${eyes.map((d) => `<path d="${d}" stroke="${fg}" stroke-width="2" stroke-linejoin="round"/>`).join("")}</g></svg>`;
  }

  private avatar(size: number) {
    return `<div style="width:${size}px;height:${size}px;border-radius:50%;display:grid;place-items:center;background:${this.col("avatar", "elevated")};border:0.5px solid ${this.edge()};box-shadow:0 1px 4px ${this.col("avatar-shadow")}">${this.mascot((size * 28) / 50)}</div>`;
  }

  private capsule(text: string, color: string) {
    return `<div style="background:${this.col("avatar", "elevated")};border:0.5px solid ${this.edge()};box-shadow:0 1px 3px ${this.col("soft-shadow")};border-radius:99px;padding:3px 10px;font-size:12px;font-weight:500;color:${color};white-space:nowrap">${text}</div>`;
  }

  private header() {
    const page = this.c.bg;
    const fade = page
      ? `linear-gradient(${[0.98, 0.93, 0.6, 0].map((a, i) => `${css({ ...page, a })} ${[0, 50, 75, 100][i]}%`).join(", ")})`
      : "";
    const button = (icon: Icon) =>
      `<div style="width:44px;height:44px;display:grid;place-items:center;${this.glass(22)}">${this.icon(icon)}</div>`;
    return `<div style="position:absolute;top:${this.top()}px;left:0;right:0;padding:4px 12px 20px;background:${fade};display:flex;align-items:flex-start;z-index:2">
<div style="width:88px;height:66px;display:flex;align-items:center">${button("menu")}</div>
<div style="flex:1;display:flex;flex-direction:column;align-items:center">${this.avatar(50)}<div style="margin-top:-6px">${this.capsule("Rome", this.col("fg"))}</div><div style="margin-top:4px">${this.capsule("Reading the trip notes", this.col("sub"))}</div></div>
<div style="width:88px;height:66px;display:flex;align-items:center;justify-content:flex-end"><div style="display:flex;${this.glass(22)}"><span style="width:44px;height:44px;display:grid;place-items:center">${this.icon("checklist", 20)}</span><span style="width:44px;height:44px;display:grid;place-items:center">${this.icon("more_vert", 20)}</span></div></div>
</div>`;
  }

  private bubble(text: string, mine = false) {
    const style = mine
      ? `background:${this.col("primary")};color:${this.col("on-primary")};margin-left:auto;border-radius:20px 20px 6px 20px`
      : `background:${this.col("bubble")};border-radius:20px 20px 20px 6px`;
    return `<div style="max-width:78%;padding:10px 14px;font-size:16px;line-height:1.3;${style}">${text}</div>`;
  }

  private button(text: string, kind: "primary" | "fill" | "danger" | "brand") {
    const style = {
      primary: `background:${this.col("primary")};color:${this.col("on-primary")}`,
      fill: `background:${this.col("fill")};color:${this.col("fg")}`,
      danger: `background:${this.col("danger-soft")};color:${this.col("destructive-text")}`,
      brand: `background:${this.col("primary-soft")};color:${this.col("primary-text")}`,
    }[kind];
    return `<span style="flex:1;text-align:center;padding:10px 12px;border-radius:99px;font-size:15px;font-weight:600;${style}">${text}</span>`;
  }

  private chip(text: string, fg: string, bg: string) {
    return `<span style="font-size:12px;font-weight:500;padding:3px 10px;border-radius:99px;color:${this.col(fg)};background:${this.col(bg)}">${text}</span>`;
  }

  private card(inner: string, waits = false) {
    const ring = waits
      ? `box-shadow:0 0 0 1.5px ${this.col("warn-ring")},0 4px 12px ${this.col("card-shadow")}`
      : `box-shadow:0 4px 12px ${this.col("card-shadow")}`;
    return `<div style="background:${this.col("elevated")};border:0.5px solid ${this.col("hair")};border-radius:18px;padding:12px 14px;${ring}">${inner}</div>`;
  }

  private composer() {
    return `<div style="position:absolute;left:12px;right:12px;bottom:30px;display:flex;align-items:center;gap:8px;padding:6px 6px 6px 12px;${this.glass(25)}">
${this.icon("add")}<span style="flex:1;color:${this.col(this.os === "android" ? "outline" : "faint")};font-size:16px">Message Rome</span><span style="padding:8px;color:${this.col("sub")}">${this.icon("mic", 20)}</span><span style="width:36px;height:36px;border-radius:50%;display:grid;place-items:center;background:${this.col("primary")};color:${this.col("on-primary")}">${this.icon("arrow_upward", 20)}</span></div>`;
  }

  private transcript() {
    const link = `<span style="color:${this.col("primary-text")};text-decoration:underline">the timetable</span>`;
    return `<div style="position:absolute;top:${this.top() + 120}px;left:16px;right:16px;display:flex;flex-direction:column;gap:10px">
<div style="text-align:center;font-size:12px;color:${this.col("faint")}">Today 08:12</div>
${this.bubble("Can you plan Saturday in Kyoto? Trains in the morning, back by 9.", true)}
${this.bubble(`The 9:20 train fits; ${link} has a later one too. Then Fushimi Inari before the crowds and lunch near Nishiki Market.`)}
${this.bubble(`I put it in <span style="background:${this.col("task-chip")};border-radius:6px;padding:1px 6px">Trip planning</span> and will book once you approve.`)}
${this.card(`<div style="font-size:12px;color:${this.col("warning-text")};font-weight:500">Needs approval</div><div style="font-weight:600;font-size:16px;margin:2px 0 4px">Book the 9:20 train to Kyoto</div><div style="font-size:13px;color:${this.col("sub")};margin-bottom:10px">Reserved seat, car 7 · ¥14,170</div><div style="display:flex;gap:8px">${this.button("Approve", "primary")}${this.button("Reject", "fill")}</div>`, true)}
<div style="display:flex;gap:8px;flex-wrap:wrap">${this.chip("Running", "running-text", "running-soft")}${this.chip("Waiting", "warning-text", "warn-soft")}${this.chip("Done", "success", "success-soft")}${this.chip("Failed", "destructive-text", "danger-soft")}</div>
</div>`;
  }

  // ─── Screens ────────────────────────────────────────────────────────────────

  chat(): string {
    return this.screen(`${this.header()}${this.transcript()}${this.composer()}`, this.col("bg"));
  }

  drawer(): string {
    const row = (
      icon: Icon,
      text: string,
      opts: { selected?: boolean; unread?: number; hint?: string } = {},
    ) => {
      const sel = opts.selected
        ? `background:${this.col("drawer-selected")};border:0.5px solid ${this.col("hair")};box-shadow:0 4px 10px ${this.col("soft-shadow")};`
        : "border:0.5px solid transparent;";
      const count = opts.unread
        ? `<span style="min-width:20px;height:20px;border-radius:10px;padding:0 6px;background:${this.col("unread")};color:#fff;font-size:11px;font-weight:600;display:grid;place-items:center">${opts.unread}</span>`
        : "";
      return `<div style="display:flex;align-items:center;gap:12px;height:48px;padding:0 12px;border-radius:14px;${sel}"><span style="color:${opts.selected ? this.col("primary-icon") : this.col("fg")}">${this.icon(icon, 22)}</span><span style="flex:1;font-size:16px">${text}${opts.hint ? `<div style="font-size:12px;color:${this.col("faint")}">${opts.hint}</div>` : ""}</span>${count}</div>`;
    };
    const board = `<div style="position:absolute;top:0;bottom:0;left:0;width:320px;background:${this.col("drawer-board", "drawer")};border-right:0.5px solid ${this.col("hair")};padding:${this.top() + 10}px 14px 18px;display:flex;flex-direction:column;z-index:3;${this.os === "android" ? "border-radius:0 18px 18px 0;" : ""}">
<div style="display:flex;align-items:center;gap:8px;height:40px;padding:0 12px;border-radius:12px;background:${this.col("drawer-field")};color:${this.col("sub")}">${this.icon("search", 20)}<span>Search</span></div>
<div style="height:10px"></div>${row("home", "Chat", { selected: true })}
<div style="height:0.5px;background:${this.col("hair")};margin:12px 12px 6px"></div>
<div style="display:flex;align-items:center;height:36px;padding:0 12px;color:${this.col("sub")};font-size:13px;font-weight:500"><span style="flex:1">Topics</span>${this.icon("add", 20)}</div>
${row("keep", "Trip planning", { hint: "Pinned" })}${row("tag", "Weekly report", { unread: 3 })}${row("tag", "Garden notes")}${row("tag", "Reading list", { unread: 12 })}${row("tag", "Tax documents")}
<div style="height:36px;padding:8px 12px;color:${this.col("faint")};font-size:13px">Older</div>
<div style="flex:1"></div>
<div style="display:flex;align-items:center;gap:12px;height:56px;padding:0 8px"><span style="width:36px;height:36px;border-radius:50%;display:grid;place-items:center;background:${this.col("primary-soft")};color:${this.col("primary-text")};font-weight:600">A</span><span style="flex:1">Alex<div style="font-size:12px;color:${this.col("sub")}">home.example</div></span><span style="width:36px;height:36px;border-radius:50%;display:grid;place-items:center;background:${this.col("drawer-field")}">${this.icon("settings", 20)}</span></div>
</div>`;
    // iOS pushes the page aside and lifts it to `drawer-page`; Android's drawer covers the page under a scrim.
    const page =
      this.os === "ios"
        ? `<div style="position:absolute;top:0;height:${PHONE.h}px;left:320px;width:${PHONE.w}px;border-radius:44px;overflow:hidden;box-shadow:-8px 0 30px rgb(0 0 0 / .12)">${new AppScreens({ ...this.c, bg: this.c["drawer-page"] ?? this.c.bg }, this.mode, this.os, this.a).chat()}</div>`
        : `<div style="position:absolute;inset:0">${this.chat()}</div><div style="position:absolute;inset:0;background:${this.col("scrim")};z-index:2"></div>`;
    const back = this.os === "ios" ? this.col("drawer-board", "drawer") : this.col("bg");
    return `<div class="screen" style="background:${back};color:${this.col("fg")};font-family:${this.font}">${page}${board}${this.statusBar()}</div>`;
  }

  private switchOn(on: boolean) {
    return this.os === "ios"
      ? `<span style="width:51px;height:31px;border-radius:16px;background:${on ? this.col("primary") : this.col("secondary-fill")};position:relative;flex:none"><i style="position:absolute;top:2px;${on ? "right" : "left"}:2px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 2px 4px rgb(0 0 0 / .2)"></i></span>`
      : `<span style="width:52px;height:32px;border-radius:16px;background:${on ? this.col("primary") : this.col("secondary-fill")};border:2px solid ${on ? this.col("primary") : this.col("faint")};position:relative;flex:none;box-sizing:border-box"><i style="position:absolute;top:${on ? 4 : 6}px;${on ? "right:4px" : "left:6px"};width:${on ? 20 : 16}px;height:${on ? 20 : 16}px;border-radius:50%;background:${on ? this.col("on-primary") : this.col("faint")}"></i></span>`;
  }

  settings(): string {
    const tile = (icon: Icon, tint = "fg") =>
      `<span style="width:32px;height:32px;border-radius:9px;display:grid;place-items:center;background:${this.col("secondary-fill")};color:${this.col(tint)}">${this.icon(icon, 20)}</span>`;
    const group = (rows: string[]) =>
      `<div style="background:${this.col("secondary-card")};border-radius:${this.os === "ios" ? 12 : 18}px;overflow:hidden">${rows.join(`<div style="height:0.5px;background:${this.col("hair")};margin-left:60px"></div>`)}</div>`;
    const item = (icon: Icon, text: string, end: string, tint?: string) =>
      `<div style="display:flex;align-items:center;gap:12px;padding:11px 14px;min-height:52px">${tile(icon, tint)}<span style="flex:1;font-size:16px">${text}</span>${end}</div>`;
    const value = (v: string) =>
      `<span style="color:${this.col("sub")}">${v}</span><span style="color:${this.col("faint")}">${this.icon("chevron_right", 20)}</span>`;
    const picked = this.mode === "dark" ? 2 : 1;
    const seg = `<div style="display:flex;padding:2px;border-radius:9px;background:${this.col("secondary-fill")};font-size:13px">${["System", "Light", "Dark"].map((t, i) => `<span style="padding:5px 10px;border-radius:7px;${i === picked ? `background:${this.col("segment-thumb")};box-shadow:0 1px 3px ${this.col("soft-shadow")};font-weight:600` : `color:${this.col("sub")}`}">${t}</span>`).join("")}</div>`;
    const head = (t: string) =>
      `<div style="color:${this.col("sub")};padding:20px 16px 8px;font-size:13px;${this.os === "ios" ? "text-transform:uppercase" : "font-weight:500"}">${t}</div>`;
    const title =
      this.os === "ios"
        ? `<div style="height:44px;display:flex;align-items:center;padding:0 8px;color:${this.col("primary-icon")}">${this.icon("arrow_back", 22)}<span style="font-size:17px">Chat</span></div><div style="padding:4px 16px 0;font-size:34px;font-weight:700">Settings</div>`
        : `<div style="height:64px;display:flex;align-items:center;gap:4px;padding:0 4px"><span style="padding:12px">${this.icon("arrow_back")}</span><span style="font-size:22px">Settings</span></div>`;
    const body = `<div style="padding-top:${this.top()}px">${title}<div style="padding:0 16px">${head("Rome")}${group([item("language", "Instance", value("home.example")), item("notifications", "Notifications", this.switchOn(true), "primary-icon")])}${head("App")}${group([item("contrast", "Appearance", seg), item("mic", "Voice", value("Calm")), item("keep", "Keep chats on this phone", this.switchOn(false))])}${head("Danger zone")}${group([`<div style="padding:15px 16px;font-size:16px;color:${this.col("destructive")}">Sign out</div>`])}</div></div>`;
    return this.screen(body, this.col("secondary-page"));
  }

  agent(): string {
    const task = (title: string, dot: string, note: string, noteColor = "sub") =>
      `<div style="display:flex;align-items:center;gap:12px;padding:12px 4px;border-bottom:0.5px solid ${this.col("hair")}"><span style="width:10px;height:10px;border-radius:50%;background:${this.col(dot)}"></span><span style="flex:1;font-size:16px">${title}<div style="font-size:13px;color:${this.col(noteColor)}">${note}</div></span><span style="color:${this.col("faint")}">${this.icon("chevron_right", 20)}</span></div>`;
    const bars = [0.4, 0.7, 0.55, 1, 0.8, 0.35, 0.6]
      .map(
        (h, i) =>
          `<span style="flex:1;height:${Math.round(h * 56)}px;border-radius:4px;background:${i === 3 ? this.col("primary") : this.col("chart-bar")}"></span>`,
      )
      .join("");
    const body = `<div style="padding-top:${this.top()}px"><div style="display:flex;justify-content:flex-end;padding:4px 12px"><span style="width:40px;height:40px;display:grid;place-items:center;${this.glass(20)}">${this.icon("close", 20)}</span></div>
<div style="display:flex;flex-direction:column;align-items:center;gap:8px;padding:4px 0 14px">${this.avatar(96)}<div style="font-size:24px;font-weight:600">Rome</div><div style="color:${this.col("sub")};font-size:14px">12 tasks this week</div></div>
<div style="margin:0 16px 12px;padding:12px 14px;border-radius:16px;background:${this.col("fill")}"><div style="font-size:12px;color:${this.col("sub")};margin-bottom:8px">Tasks per day</div><div style="display:flex;align-items:flex-end;gap:6px;height:56px">${bars}</div></div>
<div style="display:flex;justify-content:center;gap:28px;font-weight:500;border-bottom:0.5px solid ${this.col("hair")}"><span style="padding:10px 4px;border-bottom:2px solid ${this.col(this.os === "android" ? "primary" : "fg")};color:${this.col(this.os === "android" ? "primary-text" : "fg")}">Tasks</span><span style="padding:10px 4px;color:${this.col("sub")}">Outputs</span></div>
<div style="padding:4px 16px">${task("Book the train to Kyoto", "warning", "Needs you", "warning-text")}${task("Summarize the weekly report", "running", "Working", "running-text")}${task("Clean up the reading list", "success", "Done 2 h ago")}${task("Water the garden reminder", "destructive", "Failed: the calendar refused", "destructive-text")}</div></div>`;
    return this.screen(body, this.col("bg"));
  }

  /** The chat under a long-press menu on a reply and a half-height sheet: the floating layers. */
  overlays(): string {
    const item = (icon: Icon, text: string, danger = false) =>
      `<div style="display:flex;align-items:center;gap:12px;padding:${this.os === "ios" ? "11px 16px" : "12px 16px"};font-size:16px;color:${danger ? this.col(this.os === "android" ? "destructive-text" : "destructive") : this.col("fg")}"><span style="${this.os === "ios" ? "order:2;margin-left:auto" : ""}">${this.icon(icon, 20)}</span><span>${text}</span></div>`;
    const menu =
      this.os === "ios"
        ? `<div style="position:absolute;top:${this.top() + 250}px;left:40px;width:250px;z-index:5;${this.glass(14)};overflow:hidden">${[item("reply", "Reply"), item("content_copy", "Copy"), item("keep", "Pin")].join(`<div style="height:0.5px;background:${this.col("hair")}"></div>`)}<div style="height:8px;background:${this.col("hair")}"></div>${item("delete", "Delete", true)}</div>`
        : `<div style="position:absolute;top:${this.top() + 250}px;left:40px;width:230px;z-index:5;display:flex;flex-direction:column;gap:4px"><div style="background:${this.col("menu")};border:0.5px solid ${this.col("glass-edge")};border-radius:16px 16px 6px 6px;padding:4px 0;box-shadow:0 6px 16px ${this.col("card-shadow")}">${item("reply", "Reply")}${item("content_copy", "Copy")}${item("keep", "Pin")}</div><div style="background:${this.col("menu")};border:0.5px solid ${this.col("glass-edge")};border-radius:6px 6px 16px 16px;padding:4px 0;box-shadow:0 6px 16px ${this.col("card-shadow")}">${item("delete", "Delete", true)}</div></div>`;
    const sheet = `<div style="position:absolute;left:0;right:0;bottom:0;height:330px;z-index:6;background:${this.col("sheet")};border-radius:${this.os === "ios" ? 38 : 28}px ${this.os === "ios" ? 38 : 28}px 0 0;padding:10px 20px 30px;box-shadow:0 -8px 30px ${this.col("card-shadow")}">
<div style="width:36px;height:5px;border-radius:3px;background:${this.col("grabber")};margin:0 auto 14px"></div>
<div style="font-size:20px;font-weight:600">Share the trip plan</div><div style="font-size:14px;color:${this.col("sub")};margin:4px 0 14px">Anyone with the link can read it until you turn it off.</div>
<div style="display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:${this.col("fill")};font-size:14px;margin-bottom:14px"><span style="color:${this.col("primary-icon")}">${this.icon("link", 20)}</span><span style="flex:1;font-family:ui-monospace,Menlo,monospace;color:${this.col("sub")}">home.example/s/k3y0t0</span><span style="color:${this.col("primary-text")};font-weight:600">Copy</span></div>
<div style="display:flex;gap:8px;margin-bottom:10px">${this.button("Share link", "primary")}${this.button("Preview", "brand")}</div>
<div style="display:flex;gap:8px">${this.button("Done", "fill")}${this.button("Stop sharing", "danger")}</div></div>`;
    const dim = `<div style="position:absolute;inset:0;background:${this.col("sheet-scrim")};z-index:4"></div>`;
    return this.screen(`${this.header()}${this.transcript()}${dim}${menu}${sheet}`, this.col("bg"));
  }
}
