// The dashboard's main pages on a desktop, one method each, drawn from a
// theme's semantic tokens with the parts in `web-parts.ts`: the chat and its
// list, the search palette, Tasks, Routines, Projects, Apps, Memory, and three
// tabs of the Settings dialog. Each mirrors a real page; the content is made
// up, and an app's own icon art is drawn as the kit's fallback tile.

import type { Icon } from "./kit.ts";
import { WebParts } from "./web-parts.ts";

export type { WebTokens } from "./web-parts.ts";

export class WebScreens extends WebParts {
  // ─── Chat ───────────────────────────────────────────────────────────────────

  /** The floating header over a chat: the agent's badge and name, and the panel toggle. */
  private chatHeader(name: string) {
    const float = `border:1px solid ${this.fade("border", 0.6)};background:${this.fade("surface", 0.95)};box-shadow:${this.shadow(1)}`;
    return `<div style="position:absolute;top:8px;left:0;right:0;display:flex;flex-direction:column;align-items:center;z-index:3"><span style="width:44px;height:44px;border-radius:50%;display:grid;place-items:center;${float}">${this.mascot(24)}</span><span style="margin-top:-4px;height:20px;display:flex;align-items:center;padding:0 8px;border-radius:99px;font-size:13px;font-weight:500;color:${this.c("muted-foreground")};${float}">${name}</span></div>
<span style="position:absolute;top:12px;right:16px;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;z-index:3;${float}"><i style="width:14px;height:12px;border:1.5px solid ${this.c("foreground")};border-radius:3px"></i></span>`;
  }

  /** The composer: the message field, then the project, attach, and model controls. */
  private composer(placeholder: string) {
    return `<div style="border-radius:16px;border:1px solid ${this.c("border")};background:${this.fade("surface", 0.95)};box-shadow:${this.shadow(10)};padding:16px">
<div style="font-size:16px;color:${this.c("subtle-foreground")};padding:0 2px 14px">${placeholder}</div>
<div style="display:flex;align-items:center;gap:6px">${this.button("default", "ghost", { sm: true, muted: true })}<span style="color:${this.c("muted-foreground")};margin-left:-8px">${this.icon("keyboard_arrow_down", 14)}</span><span style="width:28px;height:28px;display:grid;place-items:center">${this.icon("attach_file", 16, "transform:rotate(45deg)")}</span>${this.button("Think", "ghost", { sm: true })}<span style="margin-left:-8px">${this.icon("keyboard_arrow_down", 14)}</span><span style="flex:1"></span><span style="width:32px;height:32px;border-radius:10px;display:grid;place-items:center;background:${this.c("primary")};color:${this.c("primary-foreground")};opacity:.5">${this.icon("arrow_upward", 16)}</span></div></div>`;
  }

  /** A new chat: the greeting over the composer, beside the chat list. */
  chat(): string {
    const main = `${this.chatHeader("New chat")}<div style="position:absolute;left:24px;right:24px;top:292px">${this.mascot(36)}<div style="font-size:30px;color:${this.c("muted-foreground")};margin-top:20px">Hi Alex,</div><div style="font-family:Petrona,Georgia,'Times New Roman',serif;font-size:46px;line-height:1.05;letter-spacing:-0.025em;margin:4px 0 32px">What should we create?</div>${this.composer("Type / to use a skill")}</div>`;
    return this.frame("Chat", main, { column: this.chatList() });
  }

  /** A chat in progress, with the chat list's menu open. */
  thread(): string {
    return this.conversation(true);
  }

  /** A chat in progress: a sent message, the agent's answer, an approval and a task. */
  private conversation(menuOpen: boolean): string {
    const sent = (t: string) =>
      `<div style="max-width:72%;margin-left:auto;padding:8px 12px;border-radius:16px;background:${this.c("primary")};color:${this.c("primary-foreground")}">${t}</div>`;
    const reply = (t: string) => `<div style="line-height:1.5">${t}</div>`;
    const chip = (t: string) =>
      `<span style="display:inline-flex;align-items:center;gap:4px;padding:0 4px;border-radius:4px;background:${this.fade("foreground", 0.07)}"><span style="width:12px;height:12px;border-radius:50%;border:2px solid ${this.fade("running", 0.25)};border-top-color:${this.c("running")}"></span>${t}</span>`;
    const approval = `<div style="border-radius:12px;border:1px solid ${this.c("warning-border")};background:${this.fade("warning-bg", 0.6)};overflow:hidden;font-size:14px">
<div style="display:flex;align-items:center;gap:8px;padding:8px 14px;background:${this.c("warning-bg")};border-bottom:1px solid ${this.c("warning-border")};color:${this.c("warning-fg")};font-weight:500">${this.icon("error", 16)}Needs your approval<span style="flex:1"></span><span style="height:20px;display:inline-flex;align-items:center;padding:0 8px;border-radius:99px;border:1px solid ${this.c("warning-border")};font-size:12px">Pending</span></div>
<div style="padding:12px 14px"><div style="font-size:13px;color:${this.c("subtle-foreground")}">calendar.create_event</div><div style="margin-top:4px">Book the 9:20 train to Kyoto, reserved seat in car 7, ¥14,170.</div></div>
<div style="display:flex;justify-content:flex-end;gap:8px;padding:10px 14px;background:${this.fade("surface", 0.6)};border-top:1px solid ${this.c("warning-border")}">${this.button("Reject", "outline", { sm: true })}${this.button("Approve", "primary", { sm: true })}</div></div>`;
    const task = `<div style="max-width:448px;display:flex;align-items:center;gap:10px;border-radius:16px;border:1px solid ${this.c("border")};background:${this.c("surface")};padding:8px 12px"><span style="color:${this.c("subtle-foreground")}">${this.icon("checklist", 18)}</span><span style="flex:1"><div>Find a quiet lunch place</div><div style="font-size:13px;color:${this.c("muted-foreground")}">Running · started 2 min ago</div></span><span style="color:${this.c("subtle-foreground")}">${this.icon("chevron_right", 16)}</span></div>`;
    const link = `<span style="color:${this.c("primary-text")};text-decoration:underline">the timetable</span>`;
    const main = `${this.chatHeader("Rome")}<div style="position:absolute;left:0;right:0;top:72px;bottom:150px;overflow:hidden"><div style="max-width:720px;margin:0 auto;padding:12px 24px;display:flex;flex-direction:column;gap:16px;font-size:15px">
<div style="text-align:center;font-size:13px;color:${this.c("subtle-foreground")}">Today 08:12</div>
${sent("Can you plan Saturday in Kyoto? Trains in the morning, back by nine.")}
${reply(`The 9:20 train fits; ${link} has a later one too. Then Fushimi Inari before the crowds, and lunch near Nishiki Market. I'm looking for a quiet place in ${chip("Find a quiet lunch place")}.`)}
${approval}${task}</div></div>
<div style="position:absolute;left:0;right:0;bottom:24px"><div style="max-width:720px;margin:0 auto;padding:0 24px">${this.composer("Message Rome")}</div></div>`;
    const item = (icon: Icon, t: string, on = false) =>
      `<div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;border-radius:8px;${on ? `background:${this.c("accent")};color:${this.c("accent-foreground")}` : ""}">${this.icon(icon)}${t}</div>`;
    const menu = `<div style="position:absolute;top:46px;left:330px;width:210px;padding:4px;border-radius:12px;background:${this.c("surface-elevated")};box-shadow:${this.shadow(4)},0 0 0 1px ${this.fade("foreground", 0.1)};z-index:10">${item("content_copy", "Copy link")}${item("keep", "Pin chat", true)}${item("settings", "Chat settings")}<div style="height:1px;background:${this.c("border")};margin:4px 0"></div><div style="display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;color:${this.c(this.dark ? "destructive-fg" : "destructive")}">${this.icon("delete")}Delete chat</div></div>`;
    return this.frame("Chat", main, {
      column: this.chatList("Plan Saturday in Kyoto"),
      overlay: menuOpen ? menu : "",
    });
  }

  /** The search palette (⌘K) over a chat: recent chats, the first one picked. */
  search(): string {
    const row = (icon: Icon | "#", title: string, where: string, when: string, on = false) => {
      const glyph = icon === "#" ? `<span style="font-size:20px">#</span>` : this.icon(icon, 18);
      const tile = on
        ? `background:${this.c("background")};color:${this.c("foreground")}`
        : `background:${this.c("surface-muted")};color:${this.c("muted-foreground")}`;
      return `<div style="display:flex;align-items:center;gap:12px;padding:8px;border-radius:8px;min-height:56px;${on ? `background:${this.c(this.dark ? "accent" : "surface-hover")}` : ""}"><span style="width:36px;height:36px;border-radius:8px;display:grid;place-items:center;border:1px solid ${this.c("border")};${tile}">${glyph}</span><span style="flex:1"><div>${title}</div><div style="display:flex;align-items:center;gap:4px;font-size:13px;color:${this.c("muted-foreground")}">${icon === "#" ? "Topic · " : ""}${this.icon("folder", 13)}${where}</div></span><span style="font-size:13px;color:${this.c("muted-foreground")}">${when}</span></div>`;
    };
    const dialog = this.panel(
      `<div style="height:56px;display:flex;align-items:center;gap:12px;padding:0 16px;border-bottom:1px solid ${this.c("border")}"><span style="color:${this.c("muted-foreground")}">${this.icon("search", 18)}</span><span style="flex:1;font-size:15px;color:${this.c("muted-foreground")}">Search pages, apps, and chats, or type @ to message an agent</span>${this.kbd("⌘K")}</div>
<div style="padding:12px 16px 4px;font-size:13px;color:${this.c("muted-foreground")}">Recent chats</div>
<div style="padding:0 8px 8px">${row("chat_bubble", "Plan Saturday in Kyoto", "default", "Sep 16, 1:02 AM", true)}${row("chat_bubble", "Turn a long video into notes", "default", "Sep 16, 12:05 AM")}${row("chat_bubble", "Make room for a daily walk", "default", "Sep 15, 11:04 PM")}${row("chat_bubble", "Have the market recap ready", "default", "Sep 15, 10:03 PM")}${row("#", "Card widths", "website-redesign", "Aug 8, 6:05 PM")}</div>
<div style="display:flex;align-items:center;gap:16px;padding:8px 16px;border-top:1px solid ${this.c("border")};font-size:13px;color:${this.c("muted-foreground")}"><span style="display:flex;gap:8px;align-items:center">${this.kbd("↑↓")}Navigate</span><span style="display:flex;gap:8px;align-items:center">${this.kbd("↵")}Open</span><span style="display:flex;gap:8px;align-items:center">${this.kbd("Esc")}Close</span></div>`,
      "position:absolute;left:352px;top:128px;width:576px",
    );
    return this.conversation(false).replace(/<\/div>$/, `${this.overlay(dialog, "")}</div>`);
  }

  // ─── Pages ──────────────────────────────────────────────────────────────────

  /** Tasks: the Overview tab's summary strip, its usage trend, and the recent sessions. */
  tasks(): string {
    const cell = (icon: Icon, label: string, value: string, detail: string, last = false) =>
      `<div style="flex:1;padding:4px 20px;${last ? "" : `border-right:1px solid ${this.c("border-subtle")}`}"><div style="display:flex;align-items:center;gap:6px;font-size:13px;color:${this.c("muted-foreground")}">${this.icon(icon, 14)}${label}</div><div style="font-size:18px;font-weight:500;margin:6px 0 2px">${value}</div><div style="font-size:13px;color:${this.c("muted-foreground")}">${detail}</div></div>`;
    const bars = [38, 52, 30, 64, 80, 58, 92, 70, 44, 76, 60, 86, 50, 68]
      .map(
        (h, i) =>
          `<span style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;gap:2px;height:180px"><span style="height:${Math.round(h * 0.6)}px;border-radius:3px 3px 0 0;background:${this.c("primary")}"></span><span style="height:${Math.round(h * 0.5)}px;border-radius:0 0 3px 3px;background:${this.fade("primary", i % 3 ? 0.35 : 0.2)}"></span></span>`,
      )
      .join("");
    const session = (
      letter: string,
      t: string,
      when: string,
      state: "done" | "running" | "failed",
    ) => {
      const mark =
        state === "running"
          ? `<span style="width:12px;height:12px;border-radius:50%;border:2px solid ${this.fade("running", 0.25)};border-top-color:${this.c("running")}"></span>`
          : `<span style="color:${this.c(state === "done" ? "success" : "destructive")}">${this.icon(state === "done" ? "check" : "close", 14)}</span>`;
      return `<div style="display:flex;align-items:center;gap:10px;height:52px;border-bottom:1px solid ${this.c("border-subtle")}"><span style="width:32px;height:32px;border-radius:8px;display:grid;place-items:center;border:1px solid ${this.c("border")};background:${this.c("muted")};color:${this.c("muted-foreground")}">${letter}</span><span style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t}</span>${mark}<span style="font-size:13px;color:${this.c("muted-foreground")};width:56px;text-align:right">${when}</span></div>`;
    };
    const main = `<div style="display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid ${this.c("border")};background:${this.c("background")}">${this.seg(["Overview", "Sessions"], 0)}<span style="flex:1"></span>${this.select("7 days", "128px")}${this.button("Refresh", "outline", { icon: "refresh" })}</div>
<div style="padding:20px">
<div style="display:flex;margin-bottom:20px">${cell("play_arrow", "Runs", "1,284", "+12% from last week")}${cell("forum", "Sessions", "214", "38 by routines")}${cell("graphic_eq", "Tokens", "18.4M", "9.1M cached")}${cell("description", "Estimated cost", "$42.10", "$6.01 a day", true)}</div>
<div style="display:flex;gap:24px;border-top:1px solid ${this.c("border-subtle")};padding-top:20px">
<div style="flex:1;min-width:0"><div style="display:flex;align-items:center;gap:10px;margin-bottom:16px"><span style="font-size:15px;font-weight:500;flex:1">Usage trend</span>${this.select("Tokens", "120px")}<span style="display:inline-flex;padding:3px;border-radius:8px;background:${this.c("muted")}"><span style="padding:2px 10px;border-radius:6px;background:${this.c("background")};box-shadow:${this.shadow(1)}">Model</span><span style="padding:2px 10px;color:${this.c("muted-foreground")}">App</span></span></div>
<div style="display:flex;align-items:flex-end;gap:10px;padding:12px 0;border-bottom:1px solid ${this.c("border-subtle")}">${bars}</div>
<div style="display:flex;gap:16px;margin-top:10px;font-size:13px;color:${this.c("muted-foreground")}"><span style="display:flex;align-items:center;gap:6px"><i style="width:8px;height:8px;border-radius:2px;background:${this.c("primary")}"></i>claude-sonnet</span><span style="display:flex;align-items:center;gap:6px"><i style="width:8px;height:8px;border-radius:2px;background:${this.fade("primary", 0.35)}"></i>gpt-5</span></div></div>
<div style="width:340px;border-left:1px solid ${this.c("border-subtle")};padding-left:24px"><div style="font-size:15px;font-weight:500;margin-bottom:8px">Recent sessions</div>${session("K", "Plan Saturday in Kyoto", "2m", "running")}${session("W", "Weekly report", "1h", "done")}${session("R", "Rename the photos", "3h", "failed")}${session("M", "Morning brief", "5h", "done")}${session("I", "Issue triage", "8h", "done")}</div>
</div></div>`;
    return this.frame("", main, { mainBg: this.c("background") });
  }

  /** Routines: the summary, the view switch, and the routine cards with their switches. */
  routines(): string {
    const stat = (label: string, value: string, muted = false) =>
      `<div><div style="font-size:13px;color:${this.c("muted-foreground")}">${label}</div><div style="font-size:18px;font-weight:500;margin-top:4px;${muted ? `color:${this.c("muted-foreground")}` : ""}">${value}</div></div>`;
    const routine = (
      dot: "success" | "muted-foreground" | "destructive",
      title: string,
      meta: string,
      opts: { on?: boolean; stop?: boolean; failed?: boolean; paused?: boolean } = {},
    ) =>
      `<div style="display:flex;align-items:center;gap:14px;border-radius:12px;border:1px solid ${this.c("border")};background:${this.c("surface")};box-shadow:${this.shadow(1)};padding:12px 16px;margin-bottom:10px"><i style="width:8px;height:8px;border-radius:4px;background:${this.c(dot)}"></i><span style="flex:1"><div style="display:flex;align-items:center;gap:8px;font-size:15px;font-weight:500">${title}${opts.failed ? this.badge("Failed", "destructive") : ""}${opts.paused ? this.badge("Paused", "muted") : ""}</div><div style="font-size:13px;color:${this.c("muted-foreground")};margin-top:2px">${meta}</div></span>${
        opts.stop
          ? `<span style="height:28px;display:inline-flex;align-items:center;gap:6px;padding:0 10px;border-radius:8px;border:1px solid ${this.fade("destructive", 0.3)};color:${this.c("destructive-fg")};font-weight:500">${this.icon("stop_circle", 14)}Stop</span>`
          : this.button("Run now", "outline", { sm: true, icon: "play_arrow", muted: true })
      }${this.toggle(opts.on ?? true)}<span style="width:28px;display:grid;place-items:center;color:${this.c("muted-foreground")}">${this.icon("more_vert", 16, "transform:rotate(90deg)")}</span></div>`;
    const next = (t: string) => `<span style="color:${this.c("foreground")}">${t}</span>`;
    const main = `<div style="padding:32px 32px">${this.pageHead("Routines", this.button("Create routine", "primary", { icon: "add" }))}
${this.card(`<div style="display:flex;align-items:stretch"><div style="flex:1;display:flex;gap:40px;padding:20px 24px">${stat("Total", "7")}${stat("Active", "6")}${stat("Paused", "1", true)}</div><div style="width:1px;background:${this.c("border")}"></div><div style="padding:20px 24px"><div style="display:flex;align-items:center;gap:6px;font-size:13px;color:${this.c("muted-foreground")}">${this.icon("schedule", 14)}Next up</div><div style="margin-top:6px">Daily brief <span style="color:${this.c("muted-foreground")}">— in 3 hours</span></div></div></div>`, "margin-bottom:24px")}
<div style="display:flex;align-items:center;gap:12px;margin-bottom:20px">${this.seg(["List", "Calendar", "Timeline"], 0, { h: 32, icons: ["checklist", "calendar_clock", "graphic_eq"] })}<span style="flex:1"></span><span style="height:32px;display:inline-flex;align-items:center;gap:8px;padding:0 12px;border-radius:10px;border:1px solid ${this.c(this.dark ? "input" : "border")};background:${this.dark ? this.fade("input", 0.3) : this.c("background")}"><span style="color:${this.c("muted-foreground")}">${this.icon("tag", 14)}</span>All routines<span style="color:${this.c("muted-foreground")}">${this.icon("keyboard_arrow_down", 14)}</span></span>${this.field("Filter routines…", { w: "240px", icon: "search", placeholder: true })}</div>
<div style="font-size:15px;font-weight:500;margin-bottom:12px">On a schedule</div>
${routine("success", "Morning brief", `Every day at 7:00 AM · next run ${next("in 5 hours")}`)}${routine("success", "Weekday inbox sweep", `Every weekday at 5:30 PM · next run ${next("in 9 hours")}`)}${routine("muted-foreground", "Rent reminder", "On the 28th of every month at 9:00 AM", { on: false, paused: true })}${routine("success", "Weekly digest", "Every Sunday at 6:00 PM", { stop: true })}
<div style="font-size:15px;font-weight:500;margin:22px 0 12px">When something happens</div>
${routine("destructive", "Ledger sync", "Whenever an expense is logged (from Expense Tracker)", { failed: true })}</div>`;
    return this.frame("", main, { mainBg: this.c("background") });
  }

  /** The file tree beside a file: Projects' and Memory's pane. */
  private tree(title: string, search: string, rows: [string, boolean][], picked?: string) {
    const row = ([name, folder]: [string, boolean]) => {
      const on = name === picked;
      return `<div style="display:flex;align-items:center;gap:6px;height:32px;padding:0 8px;border-radius:8px;${on ? `background:${this.c("info-bg")};color:${this.c("info-fg")}` : ""}"><span style="width:16px;color:${this.c("subtle-foreground")}">${folder ? this.icon("chevron_right", 16) : ""}</span><span style="color:${on ? "inherit" : this.c("subtle-foreground")}">${this.icon(folder ? "folder" : "draft", 16)}</span>${name}</div>`;
    };
    return `<div style="width:288px;flex:none;height:100%;background:${this.c("surface")};border-right:1px solid ${this.c("border")}">
<div style="display:flex;align-items:center;height:44px;padding:0 12px;border-bottom:1px solid ${this.c("border-subtle")}"><span style="flex:1;font-size:15px;font-weight:500">${title}</span><span style="color:${this.c("muted-foreground")}">${this.icon("add", 18)}</span></div>
<div style="display:flex;gap:8px;padding:8px 12px;border-bottom:1px solid ${this.c("border-subtle")}">${this.field(search, { icon: "search", placeholder: true, h: 28, w: "180px" })}${this.button("Search", "secondary", { sm: true })}</div>
<div style="padding:12px 8px">${rows.map(row).join("")}</div></div>`;
  }

  /** Projects: the project tree, and a Markdown file open beside it. */
  projects(): string {
    const tree = this.tree(
      "Projects",
      "Search project files…",
      [
        ["default", true],
        ["demo-app", true],
        ["research", true],
        ["todo.md", false],
      ],
      "todo.md",
    );
    const check = (t: string, done: boolean) =>
      `<div style="display:flex;align-items:center;gap:10px;padding:4px 0"><span style="width:16px;height:16px;border-radius:4px;display:grid;place-items:center;${done ? `background:${this.c("primary")};color:${this.c("primary-foreground")}` : `border:1px solid ${this.c("input")}`}">${done ? this.icon("check", 12) : ""}</span><span style="${done ? `color:${this.c("muted-foreground")};text-decoration:line-through` : ""}">${t}</span></div>`;
    const file = this.card(
      `<div style="display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid ${this.c("border")}"><span style="color:${this.c("subtle-foreground")}">${this.icon("draft", 16)}</span><span style="flex:1;font-weight:500">todo.md</span><span style="font-size:13px;color:${this.c("muted-foreground")}">Edited 2 h ago</span>${this.button("Ask Rome", "outline", { sm: true, icon: "auto_awesome" })}${this.button("Edit", "ghost", { sm: true })}</div>
<div style="padding:20px 24px;line-height:1.5"><div style="font-size:18px;font-weight:500;margin-bottom:12px">This week</div>${check("Book the train to Kyoto", true)}${check("Send the weekly report", true)}${check("Renew the passport", false)}${check("Find a quiet lunch place", false)}<div style="font-size:15px;font-weight:500;margin:18px 0 8px">Notes</div><div style="color:${this.c("muted-foreground")}">The maples peak in the third week of November. Keep Saturday free.</div><div style="margin-top:12px;border-radius:8px;background:${this.c("surface-muted")};padding:8px 12px;font:13px/18px ui-monospace,Menlo,monospace;color:${this.c("surface-muted-foreground")}">kyoto.json · 3 legs · 2 stops</div></div>`,
    );
    const main = `<div style="display:flex;height:100%;background:${this.c("surface-muted")}">${tree}<div style="flex:1;padding:24px">${file}</div></div>`;
    return this.frame("Projects", main);
  }

  /** Apps: my apps, the installed ones with their count, and the built-in ones. */
  apps(): string {
    const head = (t: string, n?: number) =>
      `<div style="display:flex;align-items:center;gap:10px;font-size:15px;font-weight:500;margin:28px 0 14px">${t}${n ? `<span style="padding:2px 8px;border-radius:99px;background:${this.fade("primary", 0.1)};color:${this.c("primary-text")};font-size:13px">${n}</span>` : ""}</div>`;
    const cell = (icon: string, name: string, accent = false) =>
      `<div style="width:128px;display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px 0">${icon}<span style="${accent ? `color:${this.c("primary-text")};font-weight:500` : ""}">${name}</span></div>`;
    const ghost = (icon: Icon) =>
      `<span style="width:64px;height:64px;border-radius:16px;border:1px dashed ${this.c("border-strong")};display:grid;place-items:center;color:${this.c("primary-text")}">${this.icon(icon, 28)}</span>`;
    const built = (icon: string) =>
      `<span style="width:64px;height:64px;border-radius:16px;display:grid;place-items:center;background:${this.c("surface-muted")};color:${this.c("foreground")}">${icon}</span>`;
    const update = `<span style="position:relative">${this.appTile("C", 64, 16)}<i style="position:absolute;right:-3px;top:-3px;width:12px;height:12px;border-radius:6px;background:${this.c("success")};box-shadow:0 0 0 2px ${this.c("background")}"></i></span>`;
    const main = `<div style="padding:32px 32px">${this.pageHead("Apps", `${this.button("Update all", "primary", { sm: true, icon: "arrow_downward" })}${this.button("App Store", "ghost", { sm: true })}`)}
${this.field("Search apps", { w: "384px", icon: "search", placeholder: true, h: 36 })}
${head("My apps")}<div style="display:flex">${cell(ghost("add"), "New app", true)}</div>
${head("Installed apps", 5)}<div style="display:flex;flex-wrap:wrap">${cell(this.appTile("Y", 64, 16), "YouTube Distill")}${cell(update, "Code Review")}${cell(this.appTile("I", 64, 16), "Issue Triage")}${cell(this.appTile("F", 64, 16), "Fitness Tracker")}${cell(this.appTile("S", 64, 16), "Stock Daily")}${cell(ghost("web"), "Browse store", true)}</div>
${head("Built-in apps", 6)}<div style="display:flex;flex-wrap:wrap">${cell(built(this.icon("description", 28)), "Memory")}${cell(built(this.icon("calendar_clock", 28)), "Routines")}${cell(built(this.icon("checklist", 28)), "Activity")}${cell(built(this.icon("web", 28)), "Browser")}${cell(built(this.grid(28)), "Showcases")}${cell(built(this.icon("auto_awesome", 28)), "Skills")}</div></div>`;
    return this.frame("Apps", main, { mainBg: this.c("background") });
  }

  /** Memory: the memory files, what Rome remembers, Dream, and Backup. */
  memory(): string {
    const tree = this.tree("Memory", "Search memory files…", [
      ["journal", true],
      ["projects", true],
      ["relationship", true],
      ["topics", true],
      ["IDENTITY.md", false],
      ["MEMORY.md", false],
    ]);
    const kind = (icon: Icon, t: string) =>
      `<div style="display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:8px;border:1px solid ${this.c("border")};background:${this.fade("surface-muted", 0.4)}"><span style="color:${this.c("muted-foreground")}">${this.icon(icon, 16)}</span>${t}</div>`;
    const label = (t: string) =>
      `<div style="padding:0 16px;font-size:13px;color:${this.c("muted-foreground")};margin:20px 0 8px">${t}</div>`;
    const side = `<div style="flex:1;background:${this.c("background")};padding:110px 24px 40px;overflow:hidden"><div style="max-width:512px;margin:0 auto">
${this.card(`<div style="display:flex;flex-direction:column;align-items:center;text-align:center"><span style="width:48px;height:48px;border-radius:16px;display:grid;place-items:center;background:${this.fade("primary", 0.1)};color:${this.c("primary-text")}">${this.icon("auto_awesome", 24)}</span><div style="font-size:18px;font-weight:500;margin-top:16px">What Rome remembers about you</div><div style="color:${this.c("muted-foreground")};margin-top:6px">Plain Markdown files you can open and edit anytime.</div></div><div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:20px">${kind("verified_user", "Identity")}${kind("group", "Relationships")}${kind("description", "Journal")}${kind("folder", "Projects")}</div>`, `padding:32px;box-shadow:${this.shadow(1)}`)}
${label("Dream")}${this.card(`<div style="display:flex;align-items:center;gap:16px"><span style="flex:1;color:${this.c("muted-foreground")};line-height:1.45">Every two days, Rome reviews your recent chats, updates this memory, fixes apps that broke, and saves repeated work as skills.</span><span style="display:flex;align-items:center;gap:2px;color:${this.c("primary-text")};white-space:nowrap">See what changed${this.icon("chevron_right", 16)}</span></div>`, "padding:12px 16px")}
${label("Backup")}${this.card(`<div style="display:flex;align-items:center"><span style="flex:1"><div style="font-size:15px;font-weight:500">Sync</div><div style="font-size:13px;color:${this.c("muted-foreground")}">Not connected to any source</div></span>${this.button("Connect…", "primary", { sm: true, icon: "link" })}</div>`, "padding:16px")}
<div style="padding:10px 16px;font-size:13px;color:${this.c("muted-foreground")};line-height:1.5">Keep a private, versioned copy on GitHub.<br>Channel links stay on this device and aren't backed up.</div></div></div>`;
    const main = `<div style="display:flex;height:100%;background:${this.c("surface-muted")}">${tree}${side}</div>`;
    return this.frame("", main);
  }

  // ─── Settings ───────────────────────────────────────────────────────────────

  /**
   * The Settings dialog over the new chat. The dialog is the flat variant: it
   * sets `surface` to `app-canvas`, so its panes and cards paint the canvas.
   */
  private settings(tab: string, content: string) {
    const canvas = this.c("app-canvas");
    const item = (t: string) =>
      `<div style="height:32px;display:flex;align-items:center;padding:0 10px;border-radius:8px;margin-bottom:4px;${t === tab ? `background:${this.c("accent")};color:${this.c("foreground")}` : `color:${this.c("muted-foreground")}`}">${t}</div>`;
    const shell = this.panel(
      `<div style="display:flex;height:100%"><nav style="width:208px;flex:none;padding:12px;border-right:1px solid ${this.c("border")};background:${canvas}"><div style="font-size:15px;font-weight:500;padding:8px 10px 14px">Settings</div>${["General", "Team", "Connections", "Devices", "Advanced"].map(item).join("")}</nav><div style="flex:1;position:relative;background:${canvas};padding:48px 32px 0;overflow:hidden">${content}<span style="position:absolute;top:12px;right:12px;width:28px;height:28px;display:grid;place-items:center">${this.icon("close", 18)}</span></div></div>`,
      `width:960px;height:760px;background:${canvas}`,
    );
    return this.chat().replace(/<\/div>$/, `${this.overlay(shell)}</div>`);
  }

  /** A settings section's title, with what sits at its end. */
  private section(title: string, end = "") {
    return `<div style="display:flex;align-items:center;gap:12px;margin:0 0 12px;min-height:32px"><span style="flex:1;font-size:15px;font-weight:500">${title}</span>${end}</div>`;
  }

  /** A settings row: its tile, label and line, and its control; rows part by hairlines. */
  private setRow(
    label: string,
    control: string,
    opts: { tile?: Icon; line?: string; lineColor?: string; last?: boolean } = {},
  ) {
    const tile = opts.tile
      ? `<span style="width:36px;height:36px;border-radius:8px;display:grid;place-items:center;flex:none;background:${this.c("surface-muted")};color:${this.c("muted-foreground")}">${this.icon(opts.tile, 18)}</span>`
      : "";
    return `<div style="display:flex;align-items:center;gap:12px;min-height:64px;padding:12px 0;${opts.last ? "" : `border-bottom:1px solid ${this.c("border")}`}">${tile}<span style="flex:1"><div>${label}</div>${opts.line ? `<div style="font-size:13px;margin-top:3px;color:${this.c(opts.lineColor ?? "muted-foreground")}">${opts.line}</div>` : ""}</span>${control}</div>`;
  }

  /** Settings · General: the AI tools, the names, and the appearance. */
  settingsGeneral(): string {
    const usage = (label: string, reset: string, pct: number) =>
      `<div style="flex:1;border-radius:8px;border:1px solid ${this.c("border")};background:${this.fade("surface-muted", 0.5)};padding:12px 16px"><div style="display:flex;align-items:baseline;gap:8px"><span>${label}</span><span style="flex:1;font-size:13px;color:${this.c("muted-foreground")}">${reset}</span><span>${pct}%</span></div><div style="position:relative;margin-top:10px;height:6px;border-radius:3px;background:${this.c("border-subtle")}"><i style="position:absolute;left:0;top:0;bottom:0;width:${pct}%;border-radius:3px;background:${this.c(pct > 80 ? "destructive" : pct > 50 ? "warning" : "success")}"></i><i style="position:absolute;left:9%;top:-3px;width:1.5px;height:12px;background:${this.c("muted-foreground")}"></i></div></div>`;
    const tile = (inner: string, dim = false) =>
      `<span style="width:40px;height:40px;border-radius:8px;display:grid;place-items:center;flex:none;background:${this.c("surface-muted")};${dim ? `color:${this.c("muted-foreground")}` : ""}">${inner}</span>`;
    const claude = this.card(
      `<div style="display:flex;align-items:center;gap:14px;padding:16px">${tile(this.mark("claude_mark", 22))}<span style="flex:1"><div style="display:flex;align-items:center;gap:8px;font-size:15px;font-weight:500">Claude${this.badge("Default", "info")}${this.badge("Max", "muted")}</div><div style="color:${this.c("muted-foreground")};margin-top:4px">Signed in with claude.ai</div></span>${this.badge("Connected", "success", true)}<span style="height:32px;display:inline-flex;align-items:center;padding:0 14px;border-radius:8px;border:1px solid ${this.c("border")};background:${this.c("surface-elevated")};font-weight:500">API key</span><span style="padding:0 10px;color:${this.c("destructive")};font-weight:500">Log out</span></div><div style="display:flex;gap:12px;padding:16px;border-top:1px solid ${this.c("border")}">${usage("5-hour window", "Resets in 4h 32m", 34)}${usage("7-day window", "Resets in 5d 15h", 62)}</div>`,
    );
    const chatgpt = `<div style="display:flex;align-items:center;gap:14px;padding:16px;margin-top:12px;border-radius:12px;border:1px dashed ${this.c("border-strong")}">${tile(this.mark("chatgpt_mark", 22), true)}<span style="flex:1;display:flex;align-items:center;gap:8px;font-size:15px;font-weight:500">ChatGPT${this.badge("Not connected", "muted")}</span><span style="display:flex">${this.button("Browser", "outline").replace("border-radius:10px", "border-radius:10px 0 0 10px")}${this.button("Device code", "outline").replace("border-radius:10px", "border-radius:0 10px 10px 0;margin-left:-1px")}</span></div>`;
    const content = `${this.section("AI Tools", `<span style="font-size:13px;color:${this.c("muted-foreground")}">Last checked 5 min. ago</span>${this.button("Refresh", "ghost", { sm: true, icon: "refresh", muted: true })}`)}${claude}${chatgpt}
<div style="height:32px"></div>${this.section("Names", this.button("Save", "primary", { sm: true, disabled: true }))}${this.setRow("Your name", this.field("Alex Kim", { w: "208px" }), { tile: "group" })}${this.setRow("Agent name", this.field("Rome", { w: "208px" }), { tile: "auto_awesome", last: true })}
<div style="height:28px"></div>${this.section("Appearance")}${this.setRow("Language", this.select("English"), { tile: "language" })}${this.setRow("Theme", this.select("Ember"), { tile: "contrast" })}${this.setRow("Appearance mode", this.select(this.dark ? "Dark" : "Light"), { tile: "contrast", last: true })}`;
    return this.settings("General", content);
  }

  /** Settings · Connections: what needs attention, what is connected, and what can be added. */
  settingsConnections(): string {
    const conn = (letter: string, name: string, end: string) =>
      `<div style="height:64px;display:flex;align-items:center;gap:12px;padding:0 12px;border-radius:10px;border:1px solid ${this.c("border")};background:${this.c("app-canvas")}">${this.appTile(letter, 40, 8)}<span style="flex:1">${name}</span>${end}</div>`;
    const chevron = `<span style="color:${this.c("subtle-foreground")}">${this.icon("chevron_right", 16)}</span>`;
    const grid = (cards: string[]) =>
      `<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:28px">${cards.join("")}</div>`;
    const content = `<div style="margin:-12px 0 24px">${this.field("Search connections", { icon: "search", placeholder: true, h: 36 })}</div>
${this.section("Needs attention")}${grid([conn("T", "Telegram bot", this.button("Resolve", "outline", { sm: true })), conn("G", "GitHub", this.button("Resolve", "outline", { sm: true })), conn("N", "Notion", this.button("Resolve", "outline", { sm: true }))])}
${this.section("Connected · 7")}${grid([conn("T", "Telegram account", chevron), conn("W", "WhatsApp", chevron), conn("D", "Discord", chevron), conn("E", "Email", chevron), conn("S", "Slack", chevron), conn("C", "Google Calendar", chevron), conn("F", "Feishu", chevron)])}
${this.section("Add a connection")}${grid([conn("G", "Gmail", this.button("Connect", "outline", { sm: true })), conn("O", "Outlook", this.button("Connect", "outline", { sm: true }))])}`;
    return this.settings("Connections", content);
  }

  /** Settings · Advanced: the system's state, the features, and access and privacy. */
  settingsAdvanced(): string {
    const outline = (t: string) => this.button(t, "outline", { sm: true });
    const content = `${this.section("System")}${this.setRow("Current version", outline("Retry"), { line: "Couldn't load version info.", lineColor: "destructive-fg" })}${this.setRow("Diagnosis", `${this.badge("Healthy", "success")}${outline("Details")}`, { line: "All checks passed" })}${this.setRow("Browser Use", `${this.badge("Running", "success")}${outline("Details")}`, { line: "1 browser connected", last: true })}
<div style="height:28px"></div>${this.section("Features")}${this.setRow("Spoken recaps", this.toggle(false), { line: "A short summary after long chat turns. Each uses an extra model call." })}${this.setRow("Presentation mode", this.toggle(false), { line: "Hides agent names and avatars in chat. This browser only.", last: true })}
<div style="height:28px"></div>${this.section("Access and privacy")}${this.setRow("App keys", outline("Edit keys"), { line: "1 key · Secrets apps can read, like a database password or an API key." })}${this.setRow("Vault", outline("Edit keys"), { line: "2 secrets · Secrets agents can use with your approval." })}${this.setRow("Agent platform reports", this.toggle(true), { line: "Lets your agent report Rome problems to the Rome team, with instance diagnostics.", last: true })}`;
    return this.settings("Advanced", content);
  }
}
