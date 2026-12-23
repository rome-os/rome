import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const warn = rs.hoisted(() => rs.fn());
rs.mock("../../../../logger.js", () => ({
  createLogger: () => ({ warn, info: rs.fn(), error: rs.fn(), debug: rs.fn() }),
}));

import {
  createClaudeLoginWatcher,
  stripAnsi,
  type ClaudeLoginEvent,
} from "./claude-login-watch.js";

function collect() {
  const events: ClaudeLoginEvent[] = [];
  const sends: string[] = [];
  const watcher = createClaudeLoginWatcher(
    (e) => events.push(e),
    (data) => sends.push(data),
  );
  activeWatchers.push(watcher);
  return { events, sends, watcher };
}

const activeWatchers: Array<{ dispose(): void }> = [];

afterEach(() => {
  for (const watcher of activeWatchers.splice(0)) {
    watcher.dispose();
  }
  rs.useRealTimers();
});

describe("claude login watcher, when the code prompt shows with no link read", () => {
  beforeEach(() => warn.mockClear());

  it("warns once with the link's host and path, never its token", () => {
    const { events, watcher } = collect();
    const link = "https://claude.ai/sign-in/start?t=secret-token-123";
    watcher.push(`\x1b]8;id=a1;${link}\x07${link}\x1b]8;;\x07\r\r\n`);
    watcher.push("\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\r\r\n");
    watcher.push("\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\r\r\n");
    expect(events).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toEqual({ host: "claude.ai", path: "/sign-in/start" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
  });

  it("masks a token-like path segment and reports the link above the prompt", () => {
    const { watcher } = collect();
    watcher.push("See https://docs.example.com/terms\r\r\n");
    watcher.push("https://claude.ai/s/AbCdEfGh0123456789xyz\r\r\n\r\r\nPaste code here\r\n");
    expect(warn.mock.calls[0][1]).toEqual({ host: "claude.ai", path: "/s/…" });
  });

  it("warns with no link when the output shows none", () => {
    const { watcher } = collect();
    watcher.push("Paste code here if prompted\r\n");
    expect(warn.mock.calls[0][1]).toEqual({ host: null, path: null });
  });

  it("stays quiet when the link was read", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    expect(events).toEqual([{ type: "auth_url", url: URL }]);
    expect(warn).not.toHaveBeenCalled();
  });
});

// The real shapes printed by the `claude /login` first-run wizard (an Ink TUI):
// words are positioned with cursor escapes instead of spaces — cursor-forward
// (CUF, `\x1b[1C`) and, on newer CLIs, also column-absolute (CHA, `\x1b[9G`) —
// and the sign-in URL is an OSC-8 hyperlink whose target holds the full URL
// (terminated by BEL) followed by wrapped, truncated visible text.
const URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e" +
  "&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback" +
  "&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=Ng_Xgbq3jKUzRbyOpT" +
  "&code_challenge_method=S256&state=vE31j03G9o0jslKiUO1AupHcrqrJqBOA1GOk4M0a5vU";

// OSC-8 hyperlink: `ESC ] 8 ; id=… ; <full URL> BEL <visible truncated URL> ESC ] 8 ;; BEL`.
const URL_OUTPUT =
  `\x1b]8;id=h66nb8;${URL}\x07\x1b[38;2;153;153;153m${URL.slice(0, 78)}\x1b[39m\x1b]8;;\x07\r\n` +
  "\x1b[1CPaste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted\x1b[1C>\r\n";

const URL_OUTPUT_ST =
  `\x1b]8;id=h66nb8;${URL}\x1b\\\x1b[38;2;153;153;153m${URL.slice(0, 78)}\x1b[39m\x1b]8;;\x1b\\\r\n` +
  "\x1b[1CPaste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted\x1b[1C>\r\n";

// Some terminals do not receive an OSC-8 hyperlink target from `claude`; the
// TUI falls back to a plain URL wrapped across physical terminal rows.
const WRAPPED_URL_OUTPUT =
  "\x1b[1ABrowser didn't open?\x1b[1CUse the url\x1b[1Cbelow\x1b[1Cto\x1b[1Csign\x1b[1Cin\x1b[1C(c\x1b[1Cto\x1b[1Ccopy)\r\r\n" +
  "\r\r\n" +
  `${URL.slice(0, 88)}\r\r\n` +
  `${URL.slice(88, 166)}\r\r\n` +
  `${URL.slice(166, 244)}\r\r\n` +
  `${URL.slice(244)}\r\r\n` +
  "\r\r\n" +
  "\x1b[1CPaste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted\x1b[1C>\r\n";

const THEME_OUTPUT =
  "\x1b[1CLet's\x1b[1Cget\x1b[1Cstarted.\r\n" +
  "\x1b[1C\x1b[1mChoose\x1b[1Cthe\x1b[1Ctext\x1b[1Cstyle\x1b[1Cthat\x1b[1Clooks\x1b[1Cbest\x1b[1Cwith\x1b[1Cyour\x1b[1Cterminal\x1b[22m\r\n" +
  "\x1b[1C\x1b[38;2;177;185;249m❯\x1b[1C2.\x1b[1CDark\x1b[1Cmode\x1b[1C✔\x1b[39m\r\n";

const LOGIN_OUTPUT =
  "\x1b[1mClaude Code can be used with your Claude subscription or billed based on API \r\n" +
  "usage through your Console account.\x1b[22m\r\n" +
  "Select login method:\x1b[K\r\n" +
  "\x1b[38;2;177;185;249m❯\x1b[4CClaude account with subscription · \x1b[38;2;153;153;153mPro, Max, Team, or Enterprise\r\n";

// CLI 2.1.251 shapes, captured from a live `claude /login` PTY run. The theme
// screen positions words with CHA (`\x1b[9G`) and ends rendered lines with
// CR CR LF; the login screen keeps real spaces inside its phrases and joins
// lines with CR + CUF + CUD — the same stream mixes both escape families, so
// only the theme fixture exercises the CHA→space stripping.
const THEME_OUTPUT_CHA =
  "\x1b[2GLet's\x1b[8Gget\x1b[12Gstarted.\r\r\n" +
  "\x1b[2G\x1b[1mChoose\x1b[9Gthe\x1b[13Gtext\x1b[18Gstyle\x1b[24Gthat\x1b[29Glooks\x1b[35Gbest\x1b[40Gwith\x1b[45Gyour\x1b[50Gterminal\x1b[22m\r\r\n" +
  "\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4G\x1b[38;2;153;153;153m2.\x1b[7G\x1b[38;2;78;186;101mDark\x1b[12Gmode\x1b[17G✔\x1b[39m\r\r\n";

const LOGIN_OUTPUT_CHA =
  "\x1b[1mClaude Code can be used with your Claude subscription or billed based on API \r\x1b[1C\x1b[1B" +
  "usage through your Console account.\r\x1b[1C\x1b[1B\x1b[22m\x1b[K\r\x1b[1C\x1b[1B" +
  "Select login method:\x1b[K\r\x1b[1C\x1b[2B" +
  "\x1b[38;2;177;185;249m❯\x1b[7GClaude account with subscription · \x1b[38;2;153;153;153mPro, Max, Team, or Enterprise\r\r\n";

const NOT_LOGGED_IN_OUTPUT =
  "\x1b[2m╭─── Claude Code v2.1.251 ─────────────────────────────────────────────────────╮\r\n" +
  "\x1b[2m│\x1b[22m Opus 4.7 (1M context) · API Usage Billing                            \x1b[2m│\r\n" +
  "\x1b[2m╰──────────────────────────────────────────────────────────────────────────────╯\r\n" +
  "\x1b[1C?\x1b[1Cfor\x1b[1Cshortcuts\x1b[1CNot\x1b[1Clogged\x1b[1Cin\x1b[1C·\x1b[1CRun\x1b[1C/login\r\n";

// A rejected code, printed with CUF spacing like the rest of the TUI.
const ERROR_OUTPUT =
  "\x1b[1C\x1b[38;2;255;107;128mOAuth\x1b[1Cerror:\x1b[1CInvalid\x1b[1Ccode.\x1b[1CPlease\x1b[1Cmake\x1b[1Csure\x1b[1Cthe\x1b[1Cfull\x1b[1Ccode\x1b[1Cwas\x1b[1Ccopied\x1b[39m\r\n";

const REQUEST_FAILED_OUTPUT =
  "\x1b[1C\x1b[38;2;255;107;128mOAuth\x1b[1Cerror:\x1b[1CRequest\x1b[1Cfailed\x1b[1Cwith\x1b[1Cstatus\x1b[1Ccode\x1b[1C400\x1b[39m\r\n";

const UNPARSEABLE_POST_PICKER_OUTPUT =
  "https://claude.com/cai/oauth/authorize?client_id=missing-state\r\n" +
  "\x1b[1CPaste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted\x1b[1C>\r\n";

describe("stripAnsi", () => {
  it("turns cursor-forward escapes into spaces so glued words separate", () => {
    expect(stripAnsi("Choose\x1b[1Cthe\x1b[1Ctext\x1b[1Cstyle")).toBe("Choose the text style");
  });

  it("turns column-absolute escapes into spaces so glued words separate", () => {
    expect(stripAnsi("Choose\x1b[9Gthe\x1b[13Gtext\x1b[18Gstyle")).toBe("Choose the text style");
  });

  it("drops OSC-8 hyperlinks and CSI colour codes", () => {
    expect(stripAnsi(`\x1b[38;2;1;2;3mhi\x1b]8;id=x;${URL}\x07link\x1b]8;;\x07\x1b[39m`)).toBe(
      "hilink",
    );
  });
});

describe("createClaudeLoginWatcher", () => {
  it("emits the auth URL from the OSC-8 hyperlink target, unwrapped", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("does not auto-advance stale picker text once the auth URL is already present", () => {
    const { events, sends, watcher } = collect();
    watcher.push(LOGIN_OUTPUT + URL_OUTPUT);
    expect(events).toContainEqual({ type: "auth_url", url: URL });
    expect(sends).toEqual([]);
  });

  it("emits the auth URL from OSC-8 hyperlinks terminated by ST", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT_ST);
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("reassembles a plain URL wrapped across terminal rows", () => {
    const { events, watcher } = collect();
    watcher.push(WRAPPED_URL_OUTPUT);
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("recovers the URL when the OSC target is split across two PTY chunks", () => {
    const { events, watcher } = collect();
    const marker = `\x1b]8;id=h66nb8;${URL}\x07`;
    const split = marker.indexOf("authorize") + 4;
    watcher.push(marker.slice(0, split));
    expect(events).toEqual([]);
    watcher.push(marker.slice(split));
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("does not emit a truncated URL before its BEL terminator arrives", () => {
    const { events, watcher } = collect();
    watcher.push(`\x1b]8;id=h66nb8;${URL}`);
    expect(events).toEqual([]);
    watcher.push("\x07");
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("does not emit a truncated plain wrapped URL before its terminator arrives", () => {
    const { events, watcher } = collect();
    const partial = WRAPPED_URL_OUTPUT.slice(0, WRAPPED_URL_OUTPUT.indexOf(URL.slice(88, 166)));
    watcher.push(partial);
    expect(events).toEqual([]);
    watcher.push(WRAPPED_URL_OUTPUT.slice(partial.length));
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("does not mistake the wrapped, truncated visible URL for the real one", () => {
    const { events, watcher } = collect();
    // Only the truncated visible fragment (ends in ESC, not BEL) — no full URL.
    watcher.push(`\x1b[38;2;153;153;153m${URL.slice(0, 78)}\x1b[39m\r\n`);
    expect(events.filter((e) => e.type === "auth_url")).toHaveLength(0);
  });

  it("emits the URL at most once across many chunks", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    watcher.push(URL_OUTPUT);
    expect(events.filter((e) => e.type === "auth_url")).toHaveLength(1);
  });

  it("also parses the plain `claude auth login` URL format (whitespace-terminated)", () => {
    const { events, watcher } = collect();
    watcher.push(`If the browser didn't open, visit: ${URL}\r\nPaste code here if prompted > `);
    expect(events).toContainEqual({ type: "auth_url", url: URL });
  });

  it("emits an auth_error with the CLI's wording when a code is rejected", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    watcher.push(ERROR_OUTPUT);
    expect(events).toContainEqual({
      type: "auth_error",
      message: "Invalid code. Please make sure the full code was copied",
    });
  });

  it("emits an auth_error for generic OAuth request failures", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    watcher.push(REQUEST_FAILED_OUTPUT);
    expect(events).toContainEqual({
      type: "auth_error",
      message: "Request failed with status code 400",
    });
  });

  it("emits a fresh auth_error for each retry, not just the first", () => {
    const { events, watcher } = collect();
    watcher.push(URL_OUTPUT);
    watcher.push(ERROR_OUTPUT);
    watcher.push(ERROR_OUTPUT);
    expect(events.filter((e) => e.type === "auth_error")).toHaveLength(2);
  });

  it("stays silent for output that is not a login flow (logout)", () => {
    const { events, sends, watcher } = collect();
    watcher.push("Logged out successfully.\r\n");
    expect(events).toEqual([]);
    expect(sends).toEqual([]);
  });

  describe("auto-advancing the first-run wizard", () => {
    it("presses Enter to accept the theme picker's default", () => {
      const { sends, watcher } = collect();
      watcher.push(THEME_OUTPUT);
      expect(sends).toEqual(["\r"]);
    });

    it("retries Enter when the theme picker remains visible and idle", () => {
      rs.useFakeTimers();
      const { sends, watcher } = collect();
      watcher.push(THEME_OUTPUT);
      expect(sends).toEqual(["\r"]);

      rs.advanceTimersByTime(1499);
      expect(sends).toEqual(["\r"]);

      rs.advanceTimersByTime(1);
      expect(sends).toEqual(["\r", "\r"]);
    });

    it("presses Enter when the theme screen shows Dark mode", () => {
      const { sends, watcher } = collect();
      watcher.push("\x1b[38;2;177;185;249m❯\x1b[1CDark\x1b[1Cmode\x1b[39m\r\n");
      expect(sends).toEqual(["\r"]);
    });

    it("presses Enter to select the Claude AI (subscription) login method", () => {
      const { sends, watcher } = collect();
      watcher.push(LOGIN_OUTPUT);
      expect(sends).toEqual(["\r"]);
    });

    it("retries Enter when the login picker remains visible and idle", () => {
      rs.useFakeTimers();
      const { sends, watcher } = collect();
      watcher.push(LOGIN_OUTPUT);
      expect(sends).toEqual(["\r"]);

      rs.advanceTimersByTime(1500);
      expect(sends).toEqual(["\r", "\r"]);
    });

    it("gives the login picker a fresh retry delay after advancing from theme", () => {
      rs.useFakeTimers();
      const { sends, watcher } = collect();
      watcher.push(THEME_OUTPUT);
      rs.advanceTimersByTime(1000);

      watcher.push(LOGIN_OUTPUT);
      expect(sends).toEqual(["\r", "\r"]);

      rs.advanceTimersByTime(499);
      expect(sends).toEqual(["\r", "\r"]);

      rs.advanceTimersByTime(1001);
      expect(sends).toEqual(["\r", "\r", "\r"]);
    });

    it("stops retrying once the auth URL arrives", () => {
      rs.useFakeTimers();
      const { sends, watcher } = collect();
      watcher.push(LOGIN_OUTPUT);
      expect(sends).toEqual(["\r"]);

      watcher.push(URL_OUTPUT);
      rs.advanceTimersByTime(1500);
      expect(sends).toEqual(["\r"]);
    });

    it("stops retrying when the code prompt arrives even if the auth URL is not parseable", () => {
      rs.useFakeTimers();
      const { events, sends, watcher } = collect();
      watcher.push(LOGIN_OUTPUT);
      expect(sends).toEqual(["\r"]);

      watcher.push(UNPARSEABLE_POST_PICKER_OUTPUT);
      expect(events.filter((e) => e.type === "auth_url")).toHaveLength(0);

      rs.advanceTimersByTime(1500);
      expect(sends).toEqual(["\r"]);
    });

    it("presses Enter when the login screen shows Claude account with subscription", () => {
      const { sends, watcher } = collect();
      watcher.push("Claude\x1b[1Caccount\x1b[1Cwith\x1b[1Csubscription\r\n");
      expect(sends).toEqual(["\r"]);
    });

    it("does not type /login itself when an initialized Claude install opens signed out", () => {
      const { sends, watcher } = collect();
      watcher.push(NOT_LOGGED_IN_OUTPUT);
      expect(sends).toEqual([]);
    });

    it("selects the Claude AI login method without injecting a slash command", () => {
      const { sends, watcher } = collect();
      watcher.push(NOT_LOGGED_IN_OUTPUT);
      watcher.push(NOT_LOGGED_IN_OUTPUT); // redraw — must stay passive
      watcher.push(LOGIN_OUTPUT);
      watcher.push(LOGIN_OUTPUT); // redraw — must not press again
      expect(sends).toEqual(["\r"]);
    });

    it("advances theme then login, one Enter per screen across chunks", () => {
      const { sends, watcher } = collect();
      watcher.push(THEME_OUTPUT);
      watcher.push(THEME_OUTPUT); // redraw — must not press again
      watcher.push(LOGIN_OUTPUT);
      watcher.push(LOGIN_OUTPUT); // redraw — must not press again
      expect(sends).toEqual(["\r", "\r"]);
    });

    it("advances theme then login on CHA-positioned screens (CLI 2.1.251)", () => {
      const { sends, watcher } = collect();
      watcher.push(THEME_OUTPUT_CHA);
      watcher.push(LOGIN_OUTPUT_CHA);
      expect(sends).toEqual(["\r", "\r"]);
    });

    it("caps retries for a stuck picker", () => {
      rs.useFakeTimers();
      const { sends, watcher } = collect();
      watcher.push(LOGIN_OUTPUT);

      rs.advanceTimersByTime(60_000);
      expect(sends).toHaveLength(8);
    });

    it("never writes to the PTY when no send callback is provided", () => {
      const events: ClaudeLoginEvent[] = [];
      const watcher = createClaudeLoginWatcher((e) => events.push(e));
      // Must not throw despite recognising the wizard screens.
      expect(() => {
        watcher.push(THEME_OUTPUT);
        watcher.push(LOGIN_OUTPUT);
      }).not.toThrow();
    });
  });
});

// CLI 2.1.354 prints a short claude.ai sign-in link with one opaque token, as
// an OSC-8 hyperlink with words placed by column-absolute escapes.
const SHORT_URL = "https://claude.ai/oauth/authorize?z-Ab3dEf6hIj9kLmN0pQrStUvWxYz_0123456789-abcd";
const SHORT_URL_OUTPUT =
  "Browser didn't open?\x1b[23GUse the URL\x1b[35Gbelow\x1b[41Gto\x1b[44Gsign\x1b[49Gin\x1b[52G" +
  "\x1b[38;5;248m(c to copy)\r\x1b[2B" +
  `\x1b]8;id=ibmvfj;${SHORT_URL}\x07${SHORT_URL}\x1b[39m\x1b]8;;\x07\r\r\n\r\r\n` +
  "\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\x1b[18Gif\x1b[21Gprompted\r\r\n";

describe("claude login watcher on the short sign-in link", () => {
  it("surfaces the link from its hyperlink target", () => {
    const { events, watcher } = collect();
    watcher.push(SHORT_URL_OUTPUT);
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it("surfaces the link when the terminal shows it as plain text", () => {
    const { events, watcher } = collect();
    watcher.push(
      `Use the URL below to sign in\r\r\n${SHORT_URL}\r\r\n\r\r\nPaste code here if prompted\r\n`,
    );
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it("reads the link from the hyperlink target when the visible text is cut short", () => {
    const { events, watcher } = collect();
    watcher.push(
      `\x1b]8;id=ibmvfj;${SHORT_URL}\x07${SHORT_URL.slice(0, 50)}\x1b]8;;\x07\r\r\n` +
        "\x1b[2GPaste\x1b[8Gcode\x1b[13Ghere\r\r\n",
    );
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it.each([
    "\r\r\n",
    "\r",
    "\r\r",
  ])("waits out a plain link cut at a row end (%j) until the rest arrives", (rowEnd) => {
    const { events, watcher } = collect();
    watcher.push(`Use the URL below to sign in\r\r\n${SHORT_URL.slice(0, 60)}${rowEnd}`);
    expect(events).toEqual([]);
    watcher.push(`${SHORT_URL.slice(60)}\r\r\n\r\r\nPaste code here if prompted\r\n`);
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it("ignores the link without its token", () => {
    const { events, watcher } = collect();
    watcher.push("https://claude.ai/oauth/authorize?\r\r\n\r\r\nPaste code here if prompted\r\n");
    expect(events).toEqual([]);
  });
});

// CLI 2.1.354 shapes, captured from a live `claude /login` PTY run in a folder
// the CLI had not seen, from a home that finished its first run.
const TRUST_OUTPUT =
  "\x1b[38;5;220m────────────────────────────────────────\x1b[39m\r\r\n" +
  "\x1b[2G\x1b[38;5;220m\x1b[1mTrust\x1b[8Gthis\x1b[13Gfolder?\x1b[22m\x1b[39m\r\r\n\r\r\n" +
  "\x1b[2G\x1b[2m│\x1b[4G\x1b[22m\x1b[1m/home/rome/.rome/default/claude-login\x1b[22m\r\r\n\r\r\n" +
  "\x1b[2GFiles\x1b[8Ghere\x1b[13Gcan\x1b[17Grun\x1b[21Gcode\x1b[26Gwithout\x1b[34Gasking.\r\r\n\r\r\n" +
  "\x1b[2G\x1b[38;5;153m❯\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\r\n" +
  "\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\r\n\r\r\n" +
  "\x1b[2G\x1b[38;5;248menter\x1b[8Gto\x1b[11Gconfirm\x1b[19G·\x1b[21Gesc\x1b[25Gto\x1b[28Gcancel\x1b[39m\r\r\n";

// The redraw after Down: the cursor leaves "No" and lands on "Yes".
const TRUST_YES_OUTPUT =
  "\x1b[1D\x1b[4B\r\x1b[1C\x1b[4A \x1b[4GNo, exit\r\x1b[1C\x1b[1B" +
  "\x1b[38;5;153m❯\x1b[4GYes, I trust this folder\x1b[39m\r\r\n\r\n\r\n\x1b[1C\x1b[3A";

// The input box once the trust screen closed and `/login` runs.
const PROMPT_BOX_OUTPUT = "\x1b[2G\x1b[38;5;153m❯\x1b[4G/login\x1b[39m\r\r\n";

// A refused code: the error wraps across rows, then waits for Enter.
const REFUSED_OUTPUT =
  "\r\x1b[2C\x1b[3A\x1b[38;5;211m✘\x1b[5GOAuth error: That code wasn't accepted. It may be incomplete, expired, " +
  "\r\x1b[4C\x1b[1Balready used, or from an earlier sign-in attempt. Sign in again to get a " +
  "\r\x1b[2C\x1b[1B\x1b[39m  \x1b[38;5;211mnew code.\x1b[39m\x1b[K\r\r\n\r\r\n" +
  "\x1b[3G\x1b[38;5;153mPress\x1b[9G\x1b[1mEnter\x1b[22m to\x1b[18Gretry\x1b[39m\r\r\n\r\r\n" +
  "\x1b[3G\x1b[38;5;248mesc\x1b[7Gto\x1b[10Gcancel\x1b[39m\r\r\n";

// The same screen for a folder inside a git repository, from a live run in a
// Rome profile folder: it asks to trust the whole repository.
const TRUST_REPOSITORY_OUTPUT =
  "\x1b[38;5;220m────────────────────────────────────────\x1b[m\r\r\n" +
  " \x1b[38;5;220;1mTrust this repository?\x1b[m\r\r\n\r\n" +
  " \x1b[1m/home/rome/.rome/default\x1b[m\r\r\n\r\n" +
  " Files here can run code without asking.\r\r\n\r\n" +
  " \x1b[38;5;153m❯ \x1b[4GNo, exit\x1b[m\r\r\n" +
  "   Yes, I trust this repository\r\r\n\r\n" +
  " \x1b[38;5;248menter to confirm · \x1b[21Gesc to cancel\x1b[m\r\r\n";

const DOWN = "\x1b[B";

describe("claude login watcher on the folder-trust screen", () => {
  it("presses Down off the highlighted No, exit once the screen settles", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(299);
    expect(sends).toEqual([]);

    rs.advanceTimersByTime(1);
    expect(sends).toEqual([DOWN]);
  });

  it("confirms with Enter once Yes is highlighted", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(TRUST_YES_OUTPUT);
    rs.advanceTimersByTime(300);
    expect(sends).toEqual([DOWN, "\r"]);
  });

  it("waits for a redraw to end before answering", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(200);
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(200);
    expect(sends).toEqual([]);

    rs.advanceTimersByTime(100);
    expect(sends).toEqual([DOWN]);
  });

  it("presses Down again, never Enter, when a redraw puts the cursor back on No", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(TRUST_YES_OUTPUT);
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(1500);
    expect(sends).toEqual([DOWN, DOWN]);
  });

  it("lets no retry answer a redraw before it settles", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(300); // Down
    rs.advanceTimersByTime(1450);
    watcher.push(TRUST_YES_OUTPUT); // the Down's retry is due 50 ms later
    rs.advanceTimersByTime(100);
    watcher.push(TRUST_OUTPUT); // a redraw puts the cursor back on No
    rs.advanceTimersByTime(300);
    expect(sends).toEqual([DOWN, DOWN]);
  });

  it("sends no key to the input box that follows the screen", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(TRUST_YES_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(PROMPT_BOX_OUTPUT);
    rs.advanceTimersByTime(10_000);
    expect(sends).toEqual([DOWN, "\r"]);
  });

  it("goes on to pick the subscription login and read the link", () => {
    rs.useFakeTimers();
    const { events, sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(TRUST_YES_OUTPUT);
    rs.advanceTimersByTime(300);
    watcher.push(PROMPT_BOX_OUTPUT);
    watcher.push(LOGIN_OUTPUT_CHA);
    expect(sends).toEqual([DOWN, "\r", "\r"]);

    watcher.push(SHORT_URL_OUTPUT);
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it("leaves a whole repository untrusted", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_REPOSITORY_OUTPUT);
    rs.advanceTimersByTime(10_000);
    expect(sends).toEqual([]);
  });

  it("sends no key once disposed", () => {
    rs.useFakeTimers();
    const { sends, watcher } = collect();
    watcher.push(TRUST_OUTPUT);
    watcher.dispose();
    rs.advanceTimersByTime(10_000);
    expect(sends).toEqual([]);
  });
});

describe("claude login watcher when a code is refused (CLI 2.1.354)", () => {
  const REFUSED_MESSAGE =
    "That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier " +
    "sign-in attempt. Sign in again to get a new code.";

  it("presses Enter to retry", () => {
    const { sends, watcher } = collect();
    watcher.push(SHORT_URL_OUTPUT);
    watcher.push(REFUSED_OUTPUT);
    expect(sends).toEqual(["\r"]);
  });

  it("holds the refusal while the CLI cannot take a code", () => {
    const { events, watcher } = collect();
    watcher.push(SHORT_URL_OUTPUT);
    watcher.push(REFUSED_OUTPUT);
    watcher.push(LOGIN_OUTPUT_CHA);
    expect(events).toEqual([{ type: "auth_url", url: SHORT_URL }]);
  });

  it("surfaces the CLI's whole message just before the new sign-in's link", () => {
    const { events, sends, watcher } = collect();
    watcher.push(SHORT_URL_OUTPUT);
    watcher.push(REFUSED_OUTPUT);
    watcher.push(LOGIN_OUTPUT_CHA);
    watcher.push(SHORT_URL_OUTPUT);
    expect(sends).toEqual(["\r", "\r"]);
    expect(events).toEqual([
      { type: "auth_url", url: SHORT_URL },
      { type: "auth_error", message: REFUSED_MESSAGE },
      { type: "auth_url", url: SHORT_URL },
    ]);
  });

  it("surfaces each refusal once", () => {
    const { events, watcher } = collect();
    for (let i = 0; i < 2; i++) {
      watcher.push(SHORT_URL_OUTPUT);
      watcher.push(REFUSED_OUTPUT);
      watcher.push(LOGIN_OUTPUT_CHA);
    }
    watcher.push(SHORT_URL_OUTPUT);
    expect(events.filter((e) => e.type === "auth_error")).toHaveLength(2);
  });

  it("ends the session when the new sign-in shows no link", () => {
    rs.useFakeTimers();
    const { events, watcher } = collect();
    watcher.push(SHORT_URL_OUTPUT);
    watcher.push(REFUSED_OUTPUT);
    rs.advanceTimersByTime(19_999);
    expect(events).toHaveLength(1);

    rs.advanceTimersByTime(1);
    expect(events.at(-1)).toEqual({
      type: "error",
      message: `${REFUSED_MESSAGE} Start the sign-in again.`,
    });
  });

  it("ends the session at the ninth refusal instead of retrying", () => {
    const { events, sends, watcher } = collect();
    for (let i = 0; i < 9; i++) {
      watcher.push(REFUSED_OUTPUT);
      watcher.push(SHORT_URL_OUTPUT);
    }
    expect(sends).toHaveLength(8);
    expect(events.at(-1)).toEqual({
      type: "error",
      message: `${REFUSED_MESSAGE} Start the sign-in again.`,
    });

    watcher.push(REFUSED_OUTPUT);
    watcher.push(SHORT_URL_OUTPUT);
    expect(sends).toHaveLength(8);
    expect(events.at(-1)?.type).toBe("error");
  });
});
