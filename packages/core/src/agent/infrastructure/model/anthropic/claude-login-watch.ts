/**
 * Watches — and lightly drives — the raw PTY output of `claude /login` so a UI
 * can complete a Claude subscription login without making the user read a
 * terminal.
 *
 * The interactive first-run wizard may render first: a theme picker, then a
 * login-method picker. The watcher accepts those defaults when the terminal
 * shows "Dark mode" or "Claude account with subscription". A CLI that finished
 * its first run asks instead whether to trust the working folder, highlighting
 * "No, exit"; the watcher moves to "Yes" and confirms only once "Yes" is the
 * highlighted row. It then surfaces two signals to the client: the OAuth
 * `auth_url`, and a rejected-code `auth_error`. Before CLI 2.1.354 a rejected
 * code printed "Invalid code …" and the CLI re-read stdin for another code on
 * its own. From 2.1.354 it prints the error, then "Press Enter to retry", and
 * the retry starts a new sign-in; the watcher presses Enter and surfaces the
 * refusal together with the new sign-in's link, once the CLI can take a code
 * again. When no new link comes, or after too many refusals, it ends the
 * session with an `error`, which clients answer by offering a new sign-in.
 *
 * The first-run wizard is an Ink TUI, so its output differs from the old plain
 * `claude auth login` text: it colourises, positions words with cursor escapes
 * instead of spaces — cursor-forward (CUF) historically, with column-absolute
 * (CHA) joining it in CLI 2.1.251, and one stream can carry both — and may
 * print the sign-in URL either as an OSC-8 hyperlink or as a wrapped plain
 * URL. `stripAnsi` therefore turns CUF and CHA into a space (so glued words
 * separate for text matching) and drops the OSC/CSI noise; the URL parser
 * first tries the OSC-8 target and then rebuilds the wrapped plain URL from
 * its physical terminal lines.
 *
 * Deliberately fail-open: a parser miss (CLI reword) emits nothing and sends no
 * key, so the flow degrades to the modal's "sign-in URL never arrived" timeout
 * rather than doing the wrong thing. The matchers favour stable anchors over
 * completeness. When the code prompt shows with no link read, the watcher logs
 * one warning with the host and path of the link it saw.
 */

import { createLogger } from "../../../../logger.js";

const log = createLogger("claude-login");

export type ClaudeLoginEvent =
  | { type: "auth_url"; url: string }
  | { type: "auth_error"; message: string }
  // The sign-in cannot go on in this session; the client offers a new one.
  | { type: "error"; message: string };

// Strip the escape soup the Ink TUI emits so plain text can be matched. Order
// matters: OSC first (hyperlinks/window titles), then CUF/CHA→space (so
// cursor-positioned words don't glue together), then the remaining CSI and
// two-char escapes, then any stray ESC. Each branch is anchored on ESC (\x1b),
// so URL/text characters survive.
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // OSC … terminated by BEL or ST
    .replace(/\x1b\[[0-9]*[CG]/g, " ") // CUF / CHA (cursor positioning) → single space
    .replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, "") // other CSI sequences
    .replace(/\x1b[@-Z\\-_=>78]/g, "") // two-char (Fe/Fs) escapes, incl. DECSC/DECRC
    .replace(/\x1b/g, ""); // any stray ESC left over
}

// The subscription OAuth URL. CLI 2.1.354 prints a short claude.ai link that
// carries one opaque token; earlier CLIs print the full OAuth request on the
// `/cai/` consumer-auth path of claude.com.
const AUTH_URL_PREFIXES = [
  "https://claude.ai/oauth/authorize?",
  "https://claude.com/cai/oauth/authorize?",
] as const;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// OSC-8 hyperlink: ESC ] 8 ; params ; <url> BEL/ST. When present, the target is
// the only representation guaranteed to be unwrapped.
const OSC_AUTH_URL = new RegExp(
  `\\x1b\\]8;[^\\x07\\x1b;]*;((?:${AUTH_URL_PREFIXES.map(escapeRegExp).join("|")})[^\\x07\\x1b]+)(?:\\x07|\\x1b\\\\)`,
);

function includesAuthUrl(text: string): boolean {
  return AUTH_URL_PREFIXES.some((prefix) => text.includes(prefix));
}

// Characters permitted inside an OAuth URL. Newlines are intentionally excluded:
// the plain TUI variant wraps long URLs across terminal rows, and
// `extractPlainAuthUrl` decides which line breaks are soft wraps.
const URL_CHAR = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]$/;

// A rejected pasted code. The CLI usually prints "OAuth error: Invalid code…",
// but some malformed inputs (notably non-bracketed codes containing `#`) print
// "OAuth error: Request failed with status code 400" instead. Capture from the
// stable error phrase to the line end so the client can show the CLI's wording.
const AUTH_ERROR = /(?:Invalid code|Request failed with status code \d+)[^\r\n]*/gi;

// First-run wizard screens the watcher auto-advances with Enter, which accepts
// each screen's default: any theme, and "Claude account with subscription" —
// the Claude AI (subscription) login, which the CLI lists first.
const THEME_PROMPT = /(?:Choose the text style|Dark mode)/i;
const LOGIN_PROMPT = /(?:Select login method|Claude account with subscription)/i;
const PASTE_CODE_PROMPT = /Paste\s+code\s+here/i;

// The folder-trust screen. CLI 2.1.354 opens it before `/login` runs once the
// first-run wizard is done, which is the case for every login that expired.
// Its default is "No, exit", so Enter alone would quit: the watcher presses
// Down while "No" is highlighted and Enter only once "Yes" is. The terminal
// server runs the login in a new empty folder, so trusting it lets no files
// run code. "Trust this repository?", asked for a folder inside a git
// repository, would trust the whole repository and stays unanswered.
const TRUST_PROMPT = /Trust this folder\?/i;
const TRUST_NO = /^No,\s*exit/i;
const TRUST_YES = /^Yes,\s*I\s+trust\s+this\s+folder/i;
// The row an Ink picker highlights follows its ❯ cursor.
const HIGHLIGHTED_ROW = /❯\s*([^\r\n]*)/g;

// A key sent while the trust screen is still drawing can land on a redrawn
// "No, exit", which quits. The watcher answers it only after the output has
// been quiet this long.
const TRUST_SETTLE_MS = 300;

// A refused code on CLI 2.1.354: "OAuth error: …", wrapped across rows, then
// "Press Enter to retry", which starts a new sign-in.
const RETRY_ERROR = /OAuth error:\s*([\s\S]*?)\s*Press\s+Enter\s+to\s+retry/i;
const MAX_SIGN_IN_RETRIES = 8;
// The new link printed about 4 s after the retry in live runs.
const NEW_LINK_TIMEOUT_MS = 20_000;
const START_AGAIN = "Start the sign-in again.";

const ENTER = "\r";
const DOWN = "\x1b[B";
const AUTO_KEY_RETRY_MS = 1_500;
const MAX_AUTO_KEY_ATTEMPTS_PER_PROMPT = 8;

// The login output is small; this cap only guards against an unbounded stream
// that never matches. It comfortably exceeds one OAuth URL.
const MAX_BUFFER = 256 * 1024;
const PROMPT_TAIL_LENGTH = 8 * 1024;

// A screen the watcher answers, and the key it answers with.
type AutoPrompt = "theme" | "login" | "trustNo" | "trustYes";
const AUTO_PROMPT_KEY: Record<AutoPrompt, string> = {
  theme: ENTER,
  login: ENTER,
  trustNo: DOWN,
  trustYes: ENTER,
};

// The folder-trust row the latest render highlights, as the key to press: Down
// off "No", Enter on "Yes". Any other highlighted row, such as the input box
// after the screen closed, gets no key.
function trustPrompt(tail: string): AutoPrompt | null {
  const row = [...tail.matchAll(HIGHLIGHTED_ROW)].at(-1)?.[1].trim() ?? "";
  if (TRUST_NO.test(row)) return "trustNo";
  if (TRUST_YES.test(row)) return "trustYes";
  return null;
}

function isUrlChar(ch: string): boolean {
  return URL_CHAR.test(ch);
}

function leadingUrlRun(line: string): string {
  let end = 0;
  while (end < line.length && isUrlChar(line[end])) {
    end++;
  }
  return line.slice(0, end);
}

function isCompleteAuthUrl(candidate: string): boolean {
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:") return false;
    if (url.hostname === "claude.ai" && url.pathname === "/oauth/authorize") {
      return url.search.length > 1;
    }
    return (
      url.hostname === "claude.com" &&
      url.pathname === "/cai/oauth/authorize" &&
      url.searchParams.has("client_id") &&
      url.searchParams.has("state")
    );
  } catch {
    return false;
  }
}

function extractOscAuthUrl(raw: string): string | null {
  const match = raw.match(OSC_AUTH_URL);
  const candidate = match?.[1];
  return candidate && isCompleteAuthUrl(candidate) ? candidate : null;
}

function extractPlainAuthUrl(text: string): string | null {
  const starts = AUTH_URL_PREFIXES.map((prefix) => text.indexOf(prefix)).filter((i) => i !== -1);
  if (starts.length === 0) return null;
  const start = Math.min(...starts);

  // The TUI often emits CRCRLF for a rendered line ending. Collapse that to one
  // logical line break while preserving true blank lines as "\n\n" terminators.
  const lines = text.slice(start).replace(/\r+\n/g, "\n").replace(/\r+/g, "\n").split("\n");

  let candidate = "";
  let sawTerminator = false;

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();

    if (line === "") {
      // A blank line after any URL characters means the URL block is complete.
      // The empty piece after the output's last line break is no blank line: a
      // chunk can end at a row end in the middle of a wrapped URL, and a short
      // link's opaque token cannot tell a cut-off from a whole one. Wait for
      // the output that follows.
      if (candidate && index < lines.length - 1) sawTerminator = true;
      break;
    }

    const run = leadingUrlRun(line);
    if (!run) {
      if (candidate) sawTerminator = true;
      break;
    }

    // Continuation lines must be pure URL characters. A prompt like "Paste code
    // here" begins with URL-legal letters, but the following space proves it is
    // not part of the wrapped URL.
    if (candidate && run.length < line.length) {
      sawTerminator = true;
      break;
    }

    candidate += run;

    // If the line contains non-URL text after the URL run, the URL ended on this
    // line. This covers the old plain `claude auth login` shape.
    if (run.length < line.length) {
      sawTerminator = true;
      break;
    }

    // If this is the last physical line we have, wait for more PTY output before
    // emitting; otherwise a wrapped URL split across chunks would open a
    // truncated page.
    if (index === lines.length - 1) {
      break;
    }
  }

  return sawTerminator && isCompleteAuthUrl(candidate) ? candidate : null;
}

function extractAuthUrl(raw: string, text: string): string | null {
  return extractOscAuthUrl(raw) ?? extractPlainAuthUrl(text);
}

const ANY_OSC_URL = /\x1b\]8;[^\x07\x1b;]*;(https?:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
const ANY_PLAIN_URL = /https?:\/\/\S+/g;
// A path segment this long may be a token, as in a short link's opaque id.
const TOKEN_LIKE_SEGMENT = /[^/]{16,}/g;

// Host and path of the last link in the output, the one printed above the
// code prompt, for a log line. The query and any token-like path segment
// never leave this function.
function linkShape(raw: string, text: string): { host: string; path: string } | null {
  const candidate =
    [...raw.matchAll(ANY_OSC_URL)].at(-1)?.[1] ?? [...text.matchAll(ANY_PLAIN_URL)].at(-1)?.[0];
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return { host: url.host, path: url.pathname.replace(TOKEN_LIKE_SEGMENT, "…") };
  } catch {
    return null;
  }
}

export interface ClaudeLoginWatcher {
  push(chunk: string): void;
  dispose(): void;
}

/**
 * @param emit surface a parsed login event to the client
 * @param send write keystrokes back to the PTY to auto-advance the first-run
 *   wizard and the folder-trust screen; omit (e.g. in parse-only tests) to disable auto-driving
 */
export function createClaudeLoginWatcher(
  emit: (event: ClaudeLoginEvent) => void,
  send?: (data: string) => void,
): ClaudeLoginWatcher {
  // Keep the raw bytes and re-strip the whole buffer on each push: cheap for the
  // small login stream, and it transparently recovers escape sequences (and the
  // URL) split across PTY chunks without per-chunk bookkeeping.
  let raw = "";
  let urlEmitted = false;
  let missWarned = false;
  let errorsEmitted = 0;
  let latestText = "";
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryPrompt: AutoPrompt | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let signInRetries = 0;
  // A refusal waiting for the new sign-in's link: clients reopen the code box
  // on `auth_error`, and the CLI cannot take a code before that link shows.
  let pendingRefusal: string | null = null;
  let newLinkTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let attempts: Record<AutoPrompt, number> = { theme: 0, login: 0, trustNo: 0, trustYes: 0 };

  function visiblePrompt(): AutoPrompt | null {
    if (urlEmitted) return null;

    // Work from the tail instead of the whole accumulated buffer. Once the login
    // method screen appears, the earlier theme text can still be present in the
    // raw PTY history; the tail best approximates the current Ink screen without
    // building a full terminal emulator.
    const tail = latestText.slice(-PROMPT_TAIL_LENGTH);
    const rawTail = raw.slice(-PROMPT_TAIL_LENGTH);
    if (PASTE_CODE_PROMPT.test(tail) || includesAuthUrl(tail) || includesAuthUrl(rawTail)) {
      return null;
    }
    if (LOGIN_PROMPT.test(tail)) return "login";
    if (TRUST_PROMPT.test(tail)) return trustPrompt(tail);
    if (THEME_PROMPT.test(tail)) return "theme";
    return null;
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryPrompt = null;
  }

  function scheduleRetry(prompt: AutoPrompt): void {
    if (disposed) return;
    if (retryTimer !== null && retryPrompt === prompt) return;
    clearRetryTimer();
    retryPrompt = prompt;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryPrompt = null;
      // Output arrived on the trust screen less than its settle time ago: the
      // pending settle answers the screen once it is quiet.
      if (settleTimer !== null) return;
      advanceVisiblePrompt();
    }, AUTO_KEY_RETRY_MS);
  }

  function clearSettleTimer(): void {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  // Answer the screen the output now shows: the trust screen once the output
  // has settled, any other screen at once.
  function answerScreen(): void {
    const prompt = visiblePrompt();
    if (prompt !== "trustNo" && prompt !== "trustYes") {
      clearSettleTimer();
      advanceVisiblePrompt();
      return;
    }
    clearSettleTimer();
    if (disposed) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      advanceVisiblePrompt();
    }, TRUST_SETTLE_MS);
  }

  // The output after a retry belongs to a new sign-in: forget the old link,
  // errors and screens so the new link is read and its screens answered.
  function startNewSignIn(): void {
    raw = "";
    latestText = "";
    urlEmitted = false;
    missWarned = false;
    errorsEmitted = 0;
    attempts = { theme: 0, login: 0, trustNo: 0, trustYes: 0 };
    clearRetryTimer();
    clearSettleTimer();
  }

  function clearNewLinkTimer(): void {
    if (newLinkTimer !== null) {
      clearTimeout(newLinkTimer);
      newLinkTimer = null;
    }
  }

  function stop(): void {
    disposed = true;
    clearRetryTimer();
    clearSettleTimer();
    clearNewLinkTimer();
  }

  // The session cannot sign in any more: tell the client and go quiet.
  function fail(message: string): void {
    stop();
    emit({ type: "error", message });
  }

  function advanceVisiblePrompt(): void {
    if (!send || disposed) return;

    const prompt = visiblePrompt();
    if (!prompt) {
      clearRetryTimer();
      return;
    }
    if (retryTimer !== null && retryPrompt === prompt) {
      return;
    }

    if (attempts[prompt] >= MAX_AUTO_KEY_ATTEMPTS_PER_PROMPT) {
      clearRetryTimer();
      return;
    }

    attempts[prompt]++;
    send(AUTO_PROMPT_KEY[prompt]);
    scheduleRetry(prompt);
  }

  return {
    push(chunk: string): void {
      if (disposed) return;

      raw += chunk;
      if (raw.length > MAX_BUFFER) {
        raw = raw.slice(-MAX_BUFFER);
      }
      latestText = stripAnsi(raw);

      if (!urlEmitted) {
        const url = extractAuthUrl(raw, latestText);
        if (url) {
          urlEmitted = true;
          clearRetryTimer();
          clearNewLinkTimer();
          if (pendingRefusal !== null) {
            emit({ type: "auth_error", message: pendingRefusal });
            pendingRefusal = null;
          }
          emit({ type: "auth_url", url });
        }
      }

      // The CLI asks for the code only after it printed the sign-in link, so a
      // visible prompt with no link read means the CLI changed the link's shape.
      if (!urlEmitted && !missWarned && PASTE_CODE_PROMPT.test(latestText)) {
        missWarned = true;
        log.warn(
          "Claude login asked for a code but no sign-in link was recognized",
          linkShape(raw, latestText) ?? { host: null, path: null },
        );
      }

      // A refused code on CLI 2.1.354 waits for Enter to start a new sign-in.
      // Press Enter, read the new sign-in from a clean slate, and hold the CLI's
      // wording until its link shows, unless an older-format line already
      // surfaced it.
      const refused = latestText.match(RETRY_ERROR);
      if (refused) {
        const message = refused[1].replace(/\s+/g, " ").trim();
        const alreadySurfaced = errorsEmitted > 0;
        startNewSignIn();
        if (!send) {
          if (!alreadySurfaced) emit({ type: "auth_error", message });
          return;
        }
        if (signInRetries >= MAX_SIGN_IN_RETRIES) {
          fail(`${message} ${START_AGAIN}`);
          return;
        }
        signInRetries++;
        send(ENTER);
        pendingRefusal = alreadySurfaced ? null : message;
        clearNewLinkTimer();
        newLinkTimer = setTimeout(() => {
          newLinkTimer = null;
          fail(`${message} ${START_AGAIN}`);
        }, NEW_LINK_TIMEOUT_MS);
        return;
      }

      // Auto-advance the first-run wizard and the folder-trust screen. If a key
      // is dropped and the same screen stays visible, a scheduled retry presses
      // it again even if the TUI is otherwise idle.
      answerScreen();

      // Each rejected code prints a fresh "Invalid code" line; emit only the
      // ones not seen yet so a re-paste after a typo isn't swallowed.
      const errors = latestText.match(AUTH_ERROR) ?? [];
      for (; errorsEmitted < errors.length; errorsEmitted++) {
        emit({ type: "auth_error", message: errors[errorsEmitted].trim() });
      }
    },
    dispose(): void {
      stop();
    },
  };
}
