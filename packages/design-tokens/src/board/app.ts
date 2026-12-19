// The iOS and Android apps' main screens, one method each, drawn from the
// native colors with the parts in `app-parts.ts`. Each mirrors a real screen
// of its app; where the two apps differ (the drawer, Settings, the Agent
// page's tabs), so do the drawings. The content is made up.

import { AppParts, type TaskState } from "./app-parts.ts";
import { type Icon, PHONE } from "./kit.ts";

export class AppScreens extends AppParts {
  // ─── Sign-in ────────────────────────────────────────────────────────────────

  /** Sign-in: the mascot, the title and the providers' buttons. */
  login(): string {
    if (this.ios) {
      // Google's white button with its outline on a light page (LoginView.swift), not a token.
      const provider = (mark: string, text: string) =>
        `<div style="height:44px;border-radius:99px;background:#fff;color:#000;display:flex;align-items:center;justify-content:center;gap:10px;font-size:17px;font-weight:500;${this.mode === "light" ? "border:1px solid #747775" : ""}">${mark}${text}</div>`;
      const body = `<div style="position:absolute;left:0;right:0;top:370px;display:flex;flex-direction:column;align-items:center">${this.mascot(96)}<div style="font-size:30px;font-weight:600;margin-top:28px">Rome</div><div style="font-size:16px;color:${this.col("sub")};margin-top:6px">Sign in to open your Rome</div></div>
<div style="position:absolute;left:20px;right:20px;bottom:110px;display:flex;flex-direction:column;gap:14px">${provider(this.mark("google_mark", 18), "Continue with Google")}${provider(this.mark("microsoft_mark", 17), "Continue with Microsoft")}${provider(`<span style="font-size:19px;margin-top:-3px">&#xF8FF;</span>`, "Continue with Apple")}</div>
<div style="position:absolute;left:0;right:0;bottom:56px;text-align:center;font-size:14px;color:${this.col("sub")}">App Review sign-in</div>`;
      return this.screen(body, this.col("bg"));
    }
    const provider = (mark: string, text: string) =>
      `<div style="height:52px;border-radius:99px;border:1px solid ${this.col("outline")};background:${this.col("elevated")};display:flex;align-items:center;justify-content:center;gap:12px;font-size:16px;font-weight:500">${mark}${text}</div>`;
    const body = `<div style="position:absolute;left:24px;right:24px;top:0;bottom:0;display:flex;flex-direction:column;align-items:center;justify-content:center">${this.mascot(96)}<div style="font-size:24px;margin:28px 0 32px;text-align:center">Sign in to open your Rome</div><div style="align-self:stretch;display:flex;flex-direction:column;gap:12px">${provider(this.mark("google_mark", 18), "Continue with Google")}${provider(this.mark("microsoft_mark", 18), "Continue with Microsoft")}</div><div style="height:56px"></div></div>`;
    return this.screen(body, this.col("bg"));
  }

  // ─── Chat ───────────────────────────────────────────────────────────────────

  private transcript(inner: string, top = this.top() + 130) {
    return `<div style="position:absolute;top:${top}px;left:16px;right:16px;display:flex;flex-direction:column;gap:12px">${inner}</div>`;
  }

  /** A question the agent asks, with its choices. */
  private question() {
    const option = (t: string) =>
      `<div style="padding:12px 16px;border-radius:16px;background:${this.col("fill")};font-size:17px">${t}</div>`;
    return this.card(
      `<div style="font-size:18px;font-weight:600;line-height:1.3;margin-bottom:14px">Window or aisle for the Kyoto train?</div><div style="display:flex;flex-direction:column;gap:10px">${option("Window")}${option("Aisle")}<div style="padding:12px 16px;border-radius:16px;background:${this.col("fill")};font-size:17px;color:${this.col("faint")}">Or write your own…</div></div><div style="display:flex;justify-content:flex-end;align-items:center;gap:6px;margin-top:14px">${this.pill("Skip", "quiet")}<span style="opacity:.4">${this.pill("Send", "primary")}</span></div>`,
    );
  }

  /** An action waiting for approval: its fields, Reject and Approve. */
  private approval() {
    const field = (k: string, v: string) =>
      `<div style="display:flex;gap:18px;padding:11px 0;font-size:16px"><span style="width:44px;color:${this.col("sub")}">${k}</span><span>${v}</span></div>`;
    return this.card(
      `<div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">${this.tile(this.icon("calendar_clock", 20), 40, "fill", "fg", 10)}<span><div style="font-size:13px;color:${this.col("sub")}">Needs approval</div><div style="font-size:18px;font-weight:600">Add to calendar</div></span></div><div style="border-radius:16px;background:${this.col("fill")};padding:2px 16px">${field("Title", "Weekly design review")}<div style="height:0.5px;background:${this.col("hair")}"></div>${field("Time", "Tomorrow 15:00–15:30")}</div><div style="display:flex;justify-content:flex-end;align-items:center;gap:6px;margin-top:14px">${this.pill("Reject", "quiet")}${this.pill("Approve", "primary")}</div>`,
    );
  }

  /** Chat: on iOS a question and an approval in the transcript; on Android a plain exchange with a reply. */
  chat(): string {
    if (this.ios) {
      const body = `${this.header("Working")}${this.transcript(`${this.question()}${this.approval()}${this.bubble("Today: two tasks wait for you, one is running.")}${this.caption("Routine · Daily brief")}`, this.top() + 150)}${this.composer()}`;
      return this.screen(body, this.col("bg"));
    }
    const link = `<span style="color:${this.col("primary-text")};text-decoration:underline">the timetable</span>`;
    const body = `${this.header()}${this.transcript(`${this.bubble("Can you plan Saturday in Kyoto? Trains in the morning, back by nine.", { mine: true })}${this.bubble(`The 9:20 train fits; ${link} has a later one too.`)}${this.bubble("Book the 9:20 then, window seat.", { mine: true, quote: "The 9:20 train fits" })}${this.bubble("Booked. Car 7, seat 12A.")}${this.bubble("And lunch near Nishiki Market, somewhere quiet.", { mine: true })}${this.bubble("Found three; the first takes bookings.")}`, this.top() + 110)}${this.composer()}`;
    return this.screen(body, this.col("bg"));
  }

  /** A task's settled card in the chat: its question or action, and how it ended. */
  private settled(label: string, title: string, chevron = false) {
    return this.card(
      `<div style="font-size:14px;color:${this.col("sub")}">${label}</div><div style="display:flex;align-items:center;gap:4px;font-size:17px;margin-top:3px">${title}${chevron ? `<span style="color:${this.col("sub")}">${this.icon("chevron_right", 18)}</span>` : ""}</div>`,
      { pad: "13px 18px" },
    );
  }

  /** A chat after work settled: task chats, answered and approved cards, a quoted reply. */
  thread(): string {
    const taskChat = (label: string, title: string) =>
      this.card(
        `<div style="font-size:14px;color:${this.col("sub")}">${label}</div><div style="font-size:18px;font-weight:600;margin-top:8px">${title}</div>`,
      );
    const body = `${this.header()}${this.transcript(
      `${this.stamp("Wed 09:58")}${this.bubble("The sign-in page buttons sit too close, and they are hard to read in dark mode.", { mine: true })}${taskChat("Task chat", "Fix the sign-in page")}${this.settled("Coral or neutral buttons in dark mode?", "Answered: Coral", true)}${this.settled("Publish the preview", "Approved", true)}${this.bubble("Fixed: 14 pt between the buttons, and lighter text in dark mode.", { quote: "The sign-in page buttons sit too close" })}${this.stamp("Today 09:12")}${this.bubble("Translate the home page into English and Japanese.", { mine: true })}${this.bubble("On it; I opened a task.")}${taskChat(`Task chat · <span style="color:${this.col("running-text")}">Running</span>`, "Home page in two languages")}`,
      this.top() + 104,
    )}<div style="position:absolute;left:50%;bottom:92px;margin-left:-23px;z-index:4">${this.roundButton("arrow_downward", 46, { glyph: 22 })}</div>${this.composer()}`;
    return this.screen(body, this.col("bg"));
  }

  /** Android's chat menu, open under ⋮: the agent's outputs and the chat's settings. */
  chatMenu(): string {
    const item = (icon: Icon, text: string) =>
      `<div style="display:flex;align-items:center;gap:16px;padding:16px 20px;font-size:17px">${this.icon(icon, 24)}${text}</div>`;
    const menu = `<div style="position:absolute;top:${this.top() + 92}px;right:12px;width:180px;z-index:5;background:${this.col("menu")};border:0.5px solid ${this.col("glass-edge")};border-radius:18px;padding:6px 0;box-shadow:0 6px 16px ${this.col("card-shadow")}">${item("description", "Outputs")}${item("settings", "Settings")}</div>`;
    return this.chat().replace(/<\/div>$/, `${menu}</div>`);
  }

  // ─── Drawer ─────────────────────────────────────────────────────────────────

  /** The drawer: Chat, the topics with their unread counts, and the account. */
  drawer(): string {
    const row = (
      lead: string,
      text: string,
      opts: { selected?: boolean; unread?: number; muted?: boolean } = {},
    ) => {
      const sel = opts.selected
        ? `background:${this.col("drawer-selected")};border:0.5px solid ${this.col("hair")};box-shadow:0 4px 10px ${this.col("soft-shadow")};`
        : "border:0.5px solid transparent;";
      // The count is white on the unread red on both platforms, as the apps draw it.
      const count = opts.unread
        ? `<span style="min-width:22px;height:22px;border-radius:11px;padding:0 7px;background:${this.col("unread")};color:#fff;font-size:13px;font-weight:700;display:grid;place-items:center">${opts.unread}</span>`
        : "";
      return `<div style="display:flex;align-items:center;gap:16px;height:${opts.selected ? 54 : 48}px;padding:0 14px;border-radius:${this.ios ? 16 : 18}px;${sel}"><span style="width:24px;display:grid;place-items:center;color:${opts.selected ? this.col("primary-icon") : this.col("sub")}">${lead}</span><span style="flex:1;font-size:${opts.selected ? 19 : 17}px;font-weight:${opts.selected ? 600 : 400};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${opts.muted ? `color:${this.col("sub")}` : ""}">${text}</span>${count}</div>`;
    };
    const hash = `<span style="font-size:20px">#</span>`;
    const topics = [
      row(hash, "Trip to Kyoto", { unread: 2 }),
      row(hash, "What went wrong"),
      row(hash, "Kitchen renovation"),
      row(hash, "Reading notes"),
      row(hash, "Weekly report", { unread: 5 }),
      row(hash, "Headphone prices"),
      row(hash, "Coffee nearby"),
    ].join("");
    const older = this.ios
      ? ""
      : `<div style="display:flex;align-items:center;gap:16px;height:44px;padding:0 14px;color:${this.col("sub")};font-size:17px"><span style="width:24px;display:grid;place-items:center">${this.icon("keyboard_arrow_down", 20)}</span>Older · 13</div>${row(hash, "Garden notes")}${row(hash, "Tax documents")}`;
    const search = this.ios
      ? `<div style="display:flex;align-items:center;gap:10px;height:44px;padding:0 16px;margin-bottom:12px;border-radius:99px;background:${this.col("drawer-field")};color:${this.col("sub")};font-size:18px">${this.icon("search", 22)}<span>Search</span></div>`
      : "";
    const apps = this.ios ? row(this.appsGlyph(), "Apps") : "";
    const board = `<div style="position:absolute;top:0;bottom:0;left:0;width:${this.ios ? 318 : 330}px;background:${this.col("drawer-board", "drawer")};padding:${this.top() + (this.ios ? 6 : 16)}px 14px 20px;display:flex;flex-direction:column;gap:2px;z-index:3;${this.ios ? "" : "border-radius:0 24px 24px 0;"}">
${search}${row(this.icon(this.ios ? "chat_bubble" : "home", 24), "Chat", { selected: true })}${apps}
<div style="height:0.5px;background:${this.col("hair")};margin:14px 12px 10px"></div>
<div style="display:flex;align-items:center;height:40px;padding:0 12px;color:${this.col("sub")};font-size:14px;font-weight:600"><span style="flex:1;display:flex;align-items:center;gap:4px">Topics${this.icon("keyboard_arrow_down", 18)}</span>${this.icon("add", 22)}</div>
${topics}${older}<div style="flex:1"></div>
<div style="display:flex;align-items:center;gap:14px;height:64px;padding:0 6px">${this.initial("A", 42)}<span style="flex:1"><div style="font-size:18px;font-weight:600">Alex</div><div style="font-size:14px;color:${this.col("sub")}">home.example</div></span><span style="width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:${this.col("drawer-field")}">${this.icon("settings", 22)}</span></div>
</div>`;
    // iOS pushes the page aside and dims it to `drawer-page`; Android's drawer is a sheet over the page under a scrim.
    const pushed = new AppScreens(
      { ...this.c, bg: this.c["drawer-page"] ?? this.c.bg },
      this.mode,
      this.os,
      this.a,
    );
    pushed.showChrome = false;
    // Each page is isolated, so its floating header and composer stay under the drawer.
    const page = this.ios
      ? `<div style="position:absolute;top:0;height:${PHONE.h}px;left:318px;width:${PHONE.w}px;border-radius:44px;overflow:hidden;isolation:isolate;box-shadow:-8px 0 30px ${this.col("card-shadow")}">${pushed.chat()}</div>`
      : `<div style="position:absolute;inset:0;isolation:isolate">${this.chat()}</div><div style="position:absolute;inset:0;background:${this.col("scrim")};z-index:2"></div>`;
    const back = this.ios ? this.col("drawer-board", "drawer") : this.col("bg");
    return `<div class="screen" style="background:${back};color:${this.col("fg")};font-family:${this.font}">${page}${board}${this.statusBar()}${this.homeBar()}</div>`;
  }

  /** Apps' four-square glyph, which the drawable set lacks. */
  private appsGlyph() {
    const sq = (x: number, y: number) =>
      `<rect x="${x}" y="${y}" width="7.5" height="7.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/>`;
    return `<svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">${sq(3, 3)}${sq(13.5, 3)}${sq(3, 13.5)}${sq(13.5, 13.5)}</svg>`;
  }

  // ─── Menu and sheet ─────────────────────────────────────────────────────────

  /** The chat under a long-press menu on a message and a half-height sheet: the floating layers. */
  overlays(): string {
    const item = (icon: Icon, text: string, danger = false) =>
      `<div style="display:flex;align-items:center;gap:12px;padding:${this.ios ? "11px 16px" : "13px 18px"};font-size:17px;color:${danger ? this.col("destructive-text") : this.col("fg")}"><span style="${this.ios ? "order:2;margin-left:auto" : ""}">${this.icon(icon, 22)}</span><span>${text}</span></div>`;
    const menu = this.ios
      ? `<div style="position:absolute;top:${this.top() + 250}px;left:40px;width:250px;z-index:5;${this.glass(14)};overflow:hidden">${[item("reply", "Reply"), item("content_copy", "Copy"), item("keep", "Pin")].join(`<div style="height:0.5px;background:${this.col("hair")}"></div>`)}<div style="height:8px;background:${this.col("hair")}"></div>${item("delete", "Delete", true)}</div>`
      : `<div style="position:absolute;top:${this.top() + 250}px;left:40px;width:230px;z-index:5;display:flex;flex-direction:column;gap:4px"><div style="background:${this.col("menu")};border:0.5px solid ${this.col("glass-edge")};border-radius:18px 18px 6px 6px;padding:4px 0;box-shadow:0 6px 16px ${this.col("card-shadow")}">${item("reply", "Reply")}${item("content_copy", "Copy")}${item("keep", "Pin")}</div><div style="background:${this.col("menu")};border:0.5px solid ${this.col("glass-edge")};border-radius:6px 6px 18px 18px;padding:4px 0;box-shadow:0 6px 16px ${this.col("card-shadow")}">${item("delete", "Delete", true)}</div></div>`;
    const sheet = `<div style="position:absolute;left:0;right:0;bottom:0;height:340px;z-index:6;background:${this.col("sheet")};border-radius:${this.ios ? 38 : 28}px ${this.ios ? 38 : 28}px 0 0;padding:10px 20px 30px;box-shadow:0 -8px 30px ${this.col("card-shadow")}">
<div style="width:36px;height:5px;border-radius:3px;background:${this.col("grabber")};margin:0 auto 16px"></div>
<div style="font-size:21px;font-weight:600">Share the trip plan</div><div style="font-size:15px;color:${this.col("sub")};margin:4px 0 16px">Anyone with the link can read it until you turn it off.</div>
<div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:14px;background:${this.col("fill")};font-size:15px;margin-bottom:16px"><span style="color:${this.col("primary-icon")}">${this.icon("link", 20)}</span><span style="flex:1;font-family:ui-monospace,Menlo,monospace;color:${this.col("sub")}">home.example/s/k3y0t0</span><span style="color:${this.col("primary-text")};font-weight:600">Copy</span></div>
<div style="display:flex;gap:8px;margin-bottom:10px">${this.pill("Share link", "primary", true)}${this.pill("Preview", "brand", true)}</div>
<div style="display:flex;gap:8px">${this.pill("Done", "fill", true)}${this.pill("Stop sharing", "danger", true)}</div></div>`;
    const dim = `<div style="position:absolute;inset:0;background:${this.col("sheet-scrim")};z-index:4"></div>`;
    return this.chat().replace(/<\/div>$/, `${dim}${menu}${sheet}</div>`);
  }

  // ─── Search ─────────────────────────────────────────────────────────────────

  /** iOS's message search with results, the match in the accent. */
  search(): string {
    const hit = (chat: string, when: string, before: string, match: string, after: string) =>
      `<div style="padding:13px 16px"><div style="display:flex;font-size:14px;font-weight:600;color:${this.col("sub")}"><span style="flex:1">${chat}</span><span style="font-weight:400;font-size:13px">${when}</span></div><div style="font-size:17px;line-height:1.35;margin-top:4px">${before}<b style="color:${this.col("primary-text")};font-weight:600">${match}</b>${after}</div></div>`;
    const field = `<div style="margin:6px 16px 16px;height:50px;display:flex;align-items:center;gap:10px;padding:0 16px;border-radius:99px;background:${this.col("elevated")};box-shadow:0 6px 18px ${this.col("soft-shadow")};font-size:18px"><span style="color:${this.col("sub")}">${this.icon("search", 22)}</span><span style="flex:1">Kyoto</span><span style="color:${this.col("sub")}">${this.icon("cancel", 22)}</span></div>`;
    const results = `<div style="margin:0 16px">${this.group(
      [
        hit(
          "Chat",
          "2 h ago",
          "The 9:20 train to ",
          "Kyoto",
          " fits, and there is a later one too.",
        ),
        hit(
          "Trip to Kyoto",
          "Yesterday",
          "",
          "Kyoto",
          " in November: the maples peak in the third week.",
        ),
        hit("Weekly report", "Mon", "Expenses for the ", "Kyoto", " trip are in the second sheet."),
        hit("Chat", "Sep 2", "Book a quiet hotel in ", "Kyoto", " near the station."),
      ],
      16,
      "elevated",
    )}</div>`;
    const body = `<div style="padding-top:${this.top()}px"><div style="height:70px;display:flex;align-items:center;justify-content:space-between;padding:0 14px"><span style="width:46px">${this.roundButton("menu", 46, { dot: true, glyph: 22 })}</span><span style="font-size:18px;font-weight:600">Search</span><span style="width:46px"></span></div>${field}${results}</div>`;
    return this.screen(body, this.col("bg"));
  }

  // ─── The Agent page ─────────────────────────────────────────────────────────

  /** The Agent page's Tasks: grouped by what each needs, with its status mark. */
  tasks(): string {
    type Task = [TaskState, string, string];
    const groups: [string, Task[]][] = [
      [
        "Needs you",
        [["needs", "Price tracker: send the alert mail", "Waiting for approval · 10 min ago"]],
      ],
      [
        "Running",
        [
          ["running", "Home page in two languages", "Running · 2 min ago"],
          ["running", "Sort this week's meeting notes", "Running · 8 min ago"],
        ],
      ],
      [
        "Later",
        [
          ["later", "Weekly report every Monday", "Checks tomorrow"],
          ["later", "Watch for cheaper flights", "Checks in 3 hours"],
        ],
      ],
      [
        "Ended",
        [
          ["done", "Clean up the reading list", "Done · yesterday"],
          ["failed", "Water the garden reminder", "Failed: the calendar refused"],
        ],
      ],
    ];
    const lineColor = (s: TaskState) =>
      ({ needs: "warning-text", failed: "destructive-text" })[s as string] ?? "sub";
    let body: string;
    if (this.ios) {
      const row = ([s, t, l]: Task) =>
        `<div style="display:flex;align-items:center;gap:14px;padding:12px 16px">${this.taskMark(s, 24)}<span style="flex:1;min-width:0"><div style="font-size:17px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t}</div><div style="font-size:15px;color:${this.col(lineColor(s))};margin-top:2px">${l}</div></span></div>`;
      body = groups
        .map(
          ([h, rows]) =>
            `${this.sectionHead(h)}<div style="margin:0 16px">${this.group(rows.map(row), 54, "elevated")}</div>`,
        )
        .join("");
    } else {
      const row = ([s, t, l]: Task) =>
        `<div style="display:flex;align-items:center;gap:16px;padding:10px 6px 10px 16px;min-height:72px">${this.taskMark(s, 24)}<span style="flex:1;min-width:0"><div style="font-size:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${t}</div><div style="font-size:14px;color:${this.col(lineColor(s))};margin-top:2px">${l}</div></span><span style="padding:12px;color:${this.col("sub")}">${this.icon("more_vert", 22)}</span></div>`;
      body = groups.map(([h, rows]) => `${this.sectionHead(h)}${rows.map(row).join("")}`).join("");
    }
    return this.screen(
      `${this.agentHead()}${this.agentTabs(0)}<div style="${this.ios ? "padding-top:2px" : ""}">${body}</div>`,
      this.col("bg"),
    );
  }

  /** The Agent page's Outputs: the files and media its tasks wrote or showed. */
  outputs(): string {
    type Output = [Icon, string, string, string];
    const today: Output[] = [
      ["description", "Kyoto itinerary.md", "Document · Written", "12 min ago"],
      ["image", "Hotel.jpg", "Picture · Shown", "40 min ago"],
      ["table", "Price history.csv", "Table · From Price tracker", "2 h ago"],
    ];
    const earlier: Output[] = [
      ["description", "Weekly report.pdf", "Document · Written", "3 days ago"],
      ["code", "Rename photos.py", "Code · Moved or deleted", "5 days ago"],
      ["graphic_eq", "Voice note.m4a", "Audio · Shown", "6 days ago"],
    ];
    const chips = ["All", "Files", "Media"]
      .map((t, i) =>
        this.ios
          ? `<span style="padding:9px 18px;border-radius:99px;font-size:16px;font-weight:${i ? 500 : 600};${i ? `border:1px solid ${this.col("hair")};color:${this.col("sub")}` : `background:${this.col("fill-strong")}`}">${t}</span>`
          : `<span style="display:flex;align-items:center;gap:6px;height:34px;padding:0 14px;border-radius:9px;font-size:14px;font-weight:500;${i ? `border:1px solid ${this.col("outline")};color:${this.col("sub")}` : `background:${this.col("fill-strong")}`}">${i ? "" : this.icon("check", 18)}${t}</span>`,
      )
      .join("");
    const tileFill = this.ios ? "fill-strong" : "bubble";
    const row = ([icon, name, line, when]: Output) => {
      const missing = line.includes("Moved");
      return `<div style="display:flex;align-items:center;gap:14px;padding:12px ${this.ios ? 16 : 6}px 12px 16px">${this.tile(this.icon(icon, 22), 42, tileFill, "sub", 9)}<span style="flex:1;min-width:0"><div style="font-size:17px;${missing ? `color:${this.col("sub")}` : ""}">${name}</div><div style="font-size:14px;color:${this.col("sub")};margin-top:2px">${line}</div></span><span style="font-size:${this.ios ? 15 : 12}px;color:${this.col("sub")};white-space:nowrap">${when}</span>${this.ios ? "" : `<span style="padding:10px;color:${this.col("sub")}">${this.icon("more_vert", 20)}</span>`}</div>`;
    };
    const section = (h: string, rows: Output[]) =>
      this.ios
        ? `${this.sectionHead(h)}<div style="margin:0 16px">${this.group(rows.map(row), 72, "elevated")}</div>`
        : `${this.sectionHead(h)}${rows.map(row).join("")}`;
    return this.screen(
      `${this.agentHead()}${this.agentTabs(1)}<div style="display:flex;gap:10px;padding:16px 16px 0">${chips}</div>${section("Today", today)}${section("Earlier", earlier)}`,
      this.col("bg"),
    );
  }

  // ─── Settings ───────────────────────────────────────────────────────────────

  /** Settings: the account, then Rome's, the app's and the data's groups. */
  settings(): string {
    const g = (icon: Icon) => this.icon(icon, 24);
    const outside = this.ios ? "chevron_right" : "arrow_outward";
    const body = `${this.bar("Settings", "close")}${this.account()}
${this.sectionHead("Rome")}<div style="margin:0 16px">${this.group([this.row(g("auto_awesome"), "AI tools", this.chevron(), "ChatGPT · 12% of the 5-hour limit used"), this.row(g("hub"), "Connections", this.chevron()), this.row(g("group"), "Team", this.chevron())])}</div>
${this.sectionHead("General")}<div style="margin:0 16px">${this.group([this.row(g("contrast"), "Appearance", this.value("Automatic", "keyboard_arrow_down")), this.row(g("language"), "Language", this.value("English", "arrow_outward")), ...(this.ios ? [this.row(g("notifications"), "Notifications", this.toggle(false))] : [])])}</div>
${this.sectionHead("Data and privacy")}<div style="margin:0 16px">${this.group([this.row(g("link"), "Shared links", this.chevron()), this.row(g("verified_user"), "AI and your data", this.chevron()), this.row(g("lock"), "Privacy policy", `<span style="color:${this.col("sub")}">${this.icon(outside, 20)}</span>`)])}</div>`;
    return this.ios
      ? this.iosSheet(body)
      : this.screen(
          `<div style="padding-top:${this.top()}px">${body}</div>`,
          this.col("secondary-page"),
        );
  }

  /** AI tools: each signed-in provider, its use, and the default. */
  aiTools(): string {
    const provider = (
      mark: "chatgpt_mark" | "claude_mark",
      name: string,
      line: string,
      isDefault: boolean,
    ) => {
      const badge = isDefault
        ? this.ios
          ? `<span style="font-size:13px;font-weight:600;padding:3px 9px;border-radius:99px;background:${this.col("primary-soft")};color:${this.col("primary-text")}">Default</span>`
          : `<span style="font-size:14px;font-weight:500;color:${this.col("primary-text")}">Default</span>`
        : "";
      const make = isDefault
        ? ""
        : `<div style="font-size:15px;font-weight:600;color:${this.col(this.ios ? "sub" : "primary-text")};margin-top:6px">Make default</div>`;
      return `<div style="display:flex;align-items:center;gap:14px;padding:14px 16px">${this.tile(this.mark(mark, 20), 34, "secondary-fill", "fg", 9)}<span style="flex:1;min-width:0"><div style="display:flex;align-items:center;gap:8px;font-size:18px">${name}${badge}</div><div style="font-size:14px;color:${this.col("sub")};margin-top:3px">${line}</div>${make}</span><span style="padding:9px 16px;border-radius:99px;background:${this.col("fill")};font-size:15px;font-weight:600;white-space:nowrap">Log out</span></div>`;
    };
    const body = `${this.bar("AI tools", "back")}<div style="margin:${this.ios ? 4 : 8}px 16px 0">${this.group(
      [
        provider("chatgpt_mark", "ChatGPT", "Signed in · 12% used", true),
        provider("claude_mark", "Claude", "Signed in · 62% used", false),
      ],
      64,
    )}</div><div style="font-size:14px;color:${this.col("sub")};padding:10px 32px">New chats, and chats that follow the default, use the default model.</div>`;
    return this.ios
      ? this.iosSheet(body)
      : this.screen(
          `<div style="padding-top:${this.top()}px">${body}</div>`,
          this.col("secondary-page"),
        );
  }

  /** Connections: this phone's data, then the accounts and services with their state. */
  connections(): string {
    const status = (s?: "ok" | "warn" | "web") =>
      s === "web"
        ? `<span style="color:${this.col("sub")};font-size:16px">On the web</span>`
        : s
          ? `<i style="width:9px;height:9px;border-radius:50%;background:${this.col(s === "ok" ? "success" : "warning")}"></i>`
          : "";
    const svc = (lead: string, name: string, s?: "ok" | "warn" | "web") =>
      `<div style="display:flex;align-items:center;gap:14px;padding:12px 14px 12px 16px">${lead}<span style="flex:1;font-size:17px">${name}</span>${status(s)}${this.chevron()}</div>`;
    const device = this.ios
      ? `${this.sectionHead("This iPhone", `<span style="display:flex;align-items:center;gap:6px;font-weight:500"><i style="width:8px;height:8px;border-radius:50%;background:${this.col("faint")}"></i>Offline</span>`)}<div style="margin:0 16px">${this.group(
          [
            svc(this.tile(this.icon("notifications", 20), 34), "Notifications", "ok"),
            svc(this.tile(this.icon("calendar_clock", 20), 34), "Calendar"),
            svc(this.tile(this.icon("laptop_mac", 20), 34), "Devices"),
          ],
          64,
        )}</div>`
      : "";
    const services = this.group(
      [
        svc(this.letterTile("G"), "Google", "warn"),
        svc(this.letterTile("G"), "GitHub", "ok"),
        svc(this.letterTile("T"), "Telegram", "ok"),
        svc(this.letterTile("S"), "Slack", "ok"),
        svc(this.letterTile("D"), "Discord", "ok"),
        svc(this.letterTile("M"), "Microsoft"),
        svc(this.letterTile("N"), "Notion", "web"),
        svc(this.letterTile("L"), "LinkedIn", "web"),
        svc(this.letterTile("W"), "WhatsApp", "web"),
      ],
      64,
    );
    const body = `${this.bar("Connections", "back")}${device}${this.sectionHead("Accounts and services")}<div style="margin:0 16px">${services}</div>`;
    return this.ios
      ? this.iosSheet(body)
      : this.screen(
          `<div style="padding-top:${this.top()}px">${body}</div>`,
          this.col("secondary-page"),
        );
  }
}
