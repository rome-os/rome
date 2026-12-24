// The browsers the LinkedIn accounts are signed in to. The first account uses
// Rome's own browser, which is always open. LinkedIn holds one sign-in per
// browser profile, so each further account has a Chrome of its own, kept by an
// id in its credential and open only while something uses it.

import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, rm } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Effect, RcMap, Scope, Semaphore } from "effect";
import WebSocket from "ws";
import { promised } from "../../promised.js";
import {
  commandName,
  describeCause,
  OpencliCommandError,
  opencliOn,
  openLinkedInBrowserTab,
  type RunOpencli,
  sharedCdpEndpoint,
} from "./linkedin-cli.js";

const START_BROWSER = "/opt/rome/scripts/docker/rome-start-chrome-cdp.sh";
/** An X display that nobody sees: with no port, no viewer reaches it. It writes
 *  its number to the third descriptor once it is up. */
const START_DISPLAY = [
  "Xtigervnc",
  ...["-displayfd", "3", "-rfbport", "-1", "-SecurityTypes", "None"],
  ...["-geometry", "1280x800", "-depth", "24"],
] as const;
/** The kernel ends the program when Rome ends, however it does, so no two
 *  Chromes ever write one profile. */
const ENDS_WITH_ROME = ["setpriv", "--pdeathsig", "TERM", "--"] as const;
/** A poll runs several commands in a row, which then share one start. */
const IDLE_BEFORE_CLOSING = "1 minute";
/** Chrome saves its profile as it closes, and is killed after this. */
const CLOSING_LIMIT_MS = 10_000;
const CDP_LIMIT_MS = 10_000;

/** LinkedIn's cookies, which are its sign-in. */
export type LinkedInSignIn = readonly Record<string, unknown>[];

/** A browser during a sign-in. */
export interface LinkedInBrowser {
  readonly run: RunOpencli;
  /** Answers whether the tab opened. */
  openTab(url: string): Promise<boolean>;
  /** Signs the browser out of LinkedIn and answers the sign-in it held. */
  readonly takeSignIn: Effect.Effect<LinkedInSignIn, Error>;
  giveSignIn(signIn: LinkedInSignIn): Effect.Effect<void, Error>;
  isOpen(): boolean;
  /** Fails when the browser closes. */
  readonly closed: Effect.Effect<never, Error>;
}

/** `id` is an account's own browser, or null for Rome's. */
export interface LinkedInBrowsers {
  /** Runs opencli on the browser, opened out of sight when it is closed. */
  runOn(id: string | null): RunOpencli;
  /** The browser where the person sees it, until the scope closes. */
  inFront(id: string | null): Effect.Effect<LinkedInBrowser, Error, Scope.Scope>;
  /** Closes the browser and deletes its profile, with its sign-in. */
  remove(id: string): Effect.Effect<void, Error>;
  /** Removes each browser that `inUse` does not name and no sign-in has open. */
  removeUnused(inUse: Effect.Effect<ReadonlySet<string>, Error>): Effect.Effect<void, Error>;
}

export function makeLinkedInBrowsers(opts: {
  /** Holds each browser's profile, in a directory named by its id. */
  dir: string;
  /** Replace the start of a Chrome and of a display (tests). */
  startBrowser?: Command;
  startDisplay?: Command;
}): LinkedInBrowsers {
  const startBrowser = opts.startBrowser ?? [...ENDS_WITH_ROME, START_BROWSER];
  const startDisplay = opts.startDisplay ?? [...ENDS_WITH_ROME, ...START_DISPLAY];
  const shared = browserAt(sharedCdpEndpoint, () => true, Effect.never);
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (id: string) => {
    const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
    locks.set(id, lock);
    return lock;
  };

  /** Chrome on the profile of `id`, once nothing else has it open. */
  const opened = Effect.fnUntraced(function* (id: string, where: "in front" | "out of sight") {
    yield* lockOf(id).takeScoped(1);
    // On a display of its own, since a window that opens on the person's takes
    // the keyboard from what they are typing in.
    const display = where === "out of sight" ? yield* openDisplay(startDisplay) : undefined;
    return yield* openChrome(startBrowser, opts.dir, id, display);
  });

  const inBackground = Effect.runSync(
    RcMap.make({
      lookup: (id: string) => opened(id, "out of sight"),
      idleTimeToLive: IDLE_BEFORE_CLOSING,
      // Lives as long as Rome.
    }).pipe(Scope.provide(Scope.makeUnsafe())),
  );

  const deleted = (id: string) =>
    promised(() => rm(join(opts.dir, id), { recursive: true, force: true }));

  return {
    runOn: (id) => (args, runOpts) => {
      if (id === null) return shared.run(args, runOpts);
      return RcMap.get(inBackground, id).pipe(
        Effect.filterOrFail(
          (browser) => browser.isOpen(),
          () => new Error("The LinkedIn browser was closed."),
        ),
        // The next command opens it again, where the map would keep the failure
        // or the closed browser.
        Effect.tapError(() => RcMap.invalidate(inBackground, id)),
        Effect.mapError((error) => new OpencliCommandError(commandName(args), error.message)),
        Effect.flatMap((browser) => browser.run(args, runOpts)),
        Effect.scoped,
      );
    },
    inFront: (id) =>
      id === null
        ? Effect.succeed(shared)
        : Effect.andThen(RcMap.invalidate(inBackground, id), opened(id, "in front")),
    remove: (id) =>
      Effect.andThen(RcMap.invalidate(inBackground, id), lockOf(id).withPermit(deleted(id))),
    removeUnused: Effect.fnUntraced(function* (inUse) {
      const ids = yield* promised(() => readdir(opts.dir).catch(() => [] as string[]));
      if (ids.length === 0) return;
      const used = yield* inUse;
      for (const id of ids.filter((each) => !used.has(each))) {
        yield* RcMap.invalidate(inBackground, id);
        // A sign-in in progress holds the lock until its account is written,
        // so what is in use is read again under it.
        yield* lockOf(id).withPermitsIfAvailable(1)(
          Effect.flatMap(inUse, (now) => (now.has(id) ? Effect.void : deleted(id))),
        );
      }
    }),
  };
}

function browserAt(
  endpoint: () => string,
  isOpen: () => boolean,
  closed: Effect.Effect<never, Error>,
): LinkedInBrowser {
  const cookies = Effect.map(cdp(endpoint, "Storage.getCookies", {}), ({ cookies: all }) =>
    (all as Record<string, unknown>[]).filter(({ domain }) =>
      /(^|\.)linkedin\.com$/.test(String(domain)),
    ),
  );
  const setCookies = (given: LinkedInSignIn) =>
    Effect.asVoid(cdp(endpoint, "Storage.setCookies", { cookies: given }));
  return {
    run: (args, runOpts) => opencliOn(endpoint())(args, runOpts),
    openTab: (url) => openLinkedInBrowserTab(endpoint(), url),
    takeSignIn: Effect.gen(function* () {
      const signIn = (yield* cookies).map(settable);
      // CDP deletes a cookie by setting one that has expired.
      yield* setCookies(signIn.map((cookie) => ({ ...cookie, value: "", expires: 1 })));
      return signIn;
    }),
    giveSignIn: setCookies,
    isOpen,
    closed,
  };
}

/** A cookie as CDP takes it: one it answers names a session cookie's end as -1,
 *  which it would take for a date. */
function settable({ size: _size, session, expires, ...cookie }: Record<string, unknown>) {
  return session ? cookie : { ...cookie, expires };
}

/** One command to the browser as a whole. */
function cdp(
  endpoint: () => string,
  method: string,
  params: Record<string, unknown>,
): Effect.Effect<Record<string, unknown>, Error> {
  return Effect.tryPromise({
    try: async (interrupted) => {
      const signal = AbortSignal.any([interrupted, AbortSignal.timeout(CDP_LIMIT_MS)]);
      const version = await fetch(`${endpoint()}/json/version`, { signal });
      const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl: string };
      const socket = new WebSocket(webSocketDebuggerUrl);
      try {
        await once(socket, "open", { signal });
        socket.send(JSON.stringify({ id: 1, method, params }));
        const [data] = await once(socket, "message", { signal });
        const { result, error } = JSON.parse(String(data));
        if (error) throw new Error(error.message);
        return result;
      } finally {
        socket.terminate();
      }
    },
    catch: (error) => new Error(`Rome's browser did not answer ${method}: ${describeCause(error)}`),
  });
}

type Command = readonly [string, ...string[]];

/** `command` until the scope closes. */
const running = ([bin, ...args]: Command, stdio: StdioOptions, env: NodeJS.ProcessEnv = {}) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      // Its own process group, so that a kill reaches what it started too.
      spawn(bin, args, { detached: true, stdio, env: { ...process.env, ...env } }),
    ),
    (child) => Effect.promise(() => ended(child)),
  );

/** A display until the scope closes, answered by its name. */
const openDisplay = Effect.fnUntraced(function* (command: Command) {
  const server = yield* running(command, ["ignore", "ignore", "pipe", "pipe"]);
  const said = yield* saying(server, server.stdio[3] as Readable, "\n");
  return `:${said.trim()}`;
});

/** Chrome on the profile of `id` until the scope closes, answered once it takes
 *  commands. */
const openChrome = Effect.fnUntraced(function* (
  command: Command,
  dir: string,
  id: string,
  display: string | undefined,
) {
  // Chrome's cache and logs, which nothing needs once it closes.
  const scratch = join(tmpdir(), `rome-linkedin-browser-${id}`);
  yield* Effect.addFinalizer(() =>
    Effect.ignore(promised(() => rm(scratch, { recursive: true, force: true }))),
  );
  const [port, internalPort] = yield* promised(async () => {
    for (const made of [scratch, join(dir, id)]) {
      await mkdir(made, { recursive: true, mode: 0o700 });
    }
    return freePorts();
  });
  const chrome = yield* running(command, ["ignore", "pipe", "pipe"], {
    ...(display ? { DISPLAY: display } : {}),
    ROME_CHROME_USER_DATA_DIR: join(dir, id),
    ROME_CHROME_DISK_CACHE_DIR: join(scratch, "cache"),
    ROME_CHROME_LOG_DIR: scratch,
    ROME_CHROME_CDP_PORT: String(port),
    ROME_CHROME_INTERNAL_CDP_PORT: String(internalPort),
    ROME_CHROME_BIND_ADDRESS: "127.0.0.1",
    ROME_CHROME_KEEP_ALIVE: "0",
    // With OpenCLI's extension in two browsers, every opencli command that names
    // no browser is refused, and those are meant for Rome's own.
    ROME_CHROME_DISABLE_EXTENSIONS: "1",
    ROME_CHROME_URL: "about:blank",
  });
  // The script prints Chrome's version answer once Chrome takes commands, and
  // exits when it cannot start it.
  yield* saying(chrome, chrome.stdout as Readable, "webSocketDebuggerUrl");
  return browserAt(
    () => `http://127.0.0.1:${port}`,
    () => !hasEnded(chrome),
    Effect.callback<never, Error>((resume) => {
      const closed = () => resume(Effect.fail(new Error("The LinkedIn browser was closed.")));
      if (hasEnded(chrome)) closed();
      else chrome.once("exit", closed);
      return Effect.sync(() => chrome.off("exit", closed));
    }),
  );
});

/** What `child` has written to `out`, once that contains `awaited`. */
function saying(child: ChildProcess, out: Readable, awaited: string): Effect.Effect<string, Error> {
  return Effect.callback((resume) => {
    let output = "";
    let errors = "";
    const failed = (detail: string) =>
      resume(
        Effect.fail(
          new Error(
            `Rome could not open a separate browser for this LinkedIn account: ${detail.trim().slice(-300)}`,
          ),
        ),
      );
    // Both are read to the end, as a full pipe would block the child.
    out.on("data", (chunk) => {
      if (output.includes(awaited)) return;
      output += chunk;
      if (output.includes(awaited)) resume(Effect.succeed(output));
    });
    child.stderr?.on("data", (chunk) => {
      errors = (errors + chunk).slice(-1_000);
    });
    child.once("error", (error) => failed(error.message));
    child.once("close", (code) => failed(errors || `it ended with code ${code}`));
  });
}

function hasEnded(child: ChildProcess): boolean {
  // One that never started has no pid.
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

async function ended(child: ChildProcess): Promise<void> {
  if (hasEnded(child)) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const kill = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), CLOSING_LIMIT_MS);
  await exited;
  clearTimeout(kill);
}

async function freePorts(): Promise<[number, number]> {
  const servers = [createServer(), createServer()] as const;
  const portOf = async (server: (typeof servers)[number]) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return (server.address() as AddressInfo).port;
  };
  // Both are held until both are known, so they differ.
  const ports: [number, number] = [await portOf(servers[0]), await portOf(servers[1])];
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}
