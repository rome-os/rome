import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect, Exit, Fiber, Scope } from "effect";
import { makeLinkedInBrowsers } from "./linkedin-browsers.js";

// Stands in for Chrome: it logs its start and its end, and holds its profile
// between them. `$1` "broken" fails to start, "silent" never becomes ready.
const CHROME = `#!/usr/bin/env bash
log="$(dirname "$ROME_CHROME_USER_DATA_DIR")/../log"
echo "start $(basename "$ROME_CHROME_USER_DATA_DIR") on $DISPLAY" >>"$log"
echo $$ >"$(dirname "$ROME_CHROME_USER_DATA_DIR")/../pid"
trap 'echo "end $(basename "$ROME_CHROME_USER_DATA_DIR")" >>"$log"; exit 0' TERM
if [ "$1" = broken ]; then echo "no display" >&2; exit 1; fi
touch "$ROME_CHROME_USER_DATA_DIR/session"
[ "$1" = silent ] || echo '{"webSocketDebuggerUrl":"ws://x"}'
while :; do sleep 0.02; done
`;
// Its display is :7, where the person's is :1.
const DISPLAY = `#!/usr/bin/env bash
echo 7 >&3
exec sleep 60
`;
const OPENCLI = `#!/usr/bin/env bash
echo "$2"
`;

describe("the browsers of further LinkedIn accounts", () => {
  let root: string;
  let scope: Scope.Closeable;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "linkedin-browsers-test-"));
    for (const [name, script] of Object.entries({
      chrome: CHROME,
      display: DISPLAY,
      opencli: OPENCLI,
    })) {
      writeFileSync(join(root, name), script);
      chmodSync(join(root, name), 0o755);
    }
    rs.stubEnv("DISPLAY", ":1");
    rs.stubEnv("ROME_OPENCLI_BIN", join(root, "opencli"));
    scope = Scope.makeUnsafe();
  });
  afterEach(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rs.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const dir = () => join(root, "profiles");
  const browsersThat = (how = "work") =>
    makeLinkedInBrowsers({
      dir: dir(),
      startBrowser: [join(root, "chrome"), how],
      startDisplay: [join(root, "display")],
    });
  const log = () =>
    existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").trim().split("\n") : [];
  const logged = (lines: string[]) => rs.waitFor(() => expect(log()).toEqual(lines));
  const inScope = <A>(effect: Effect.Effect<A, Error, Scope.Scope>) =>
    Effect.runPromise(Scope.provide(effect, scope));

  it("opens one browser out of sight for commands that follow each other", async () => {
    const browsers = browsersThat();
    const run = browsers.runOn("a");
    const first = await Effect.runPromise(run(["linkedin", "inbox"]));
    const second = await Effect.runPromise(run(["linkedin", "inbox"]));
    expect(first.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\n$/);
    expect(second.stdout).toBe(first.stdout);
    expect(log()).toEqual(["start a on :7"]);
    await Effect.runPromise(browsers.remove("a"));
  });

  it("closes the background browser before a sign-in opens the same profile", async () => {
    const browsers = browsersThat();
    await Effect.runPromise(browsers.runOn("a")(["linkedin", "inbox"]));
    await inScope(browsers.inFront("a"));
    expect(log()).toEqual(["start a on :7", "end a", "start a on :1"]);

    // A command waits for the sign-in to end, then opens it behind again.
    const command = Effect.runPromise(browsers.runOn("a")(["linkedin", "inbox"]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(log()).toHaveLength(3);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await command;
    expect(log().slice(3)).toEqual(["end a", "start a on :7"]);
    await Effect.runPromise(browsers.remove("a"));
  });

  it("closes the browser it is still starting when stopped", async () => {
    const starting = Effect.runFork(
      Effect.scoped(browsersThat("silent").inFront("a")) as Effect.Effect<unknown, Error>,
    );
    await logged(["start a on :1"]);
    await Effect.runPromise(Fiber.interrupt(starting));
    expect(log()).toEqual(["start a on :1", "end a"]);
  });

  it("says why a browser did not start, and tries again for the next command", async () => {
    const run = browsersThat("broken").runOn("a");
    for (let time = 1; time <= 2; time++) {
      const failure = await Effect.runPromise(Effect.flip(run(["linkedin", "inbox"])));
      expect(failure.message).toContain("no display");
      expect(log()).toHaveLength(time);
    }
  });

  it("opens a browser again after it ended by itself", async () => {
    const browsers = browsersThat();
    const run = browsers.runOn("a");
    await Effect.runPromise(run(["linkedin", "inbox"]));
    process.kill(Number(readFileSync(join(root, "pid"), "utf8")), "SIGTERM");
    await logged(["start a on :7", "end a"]);
    await rs.waitFor(async () => {
      const failure = await Effect.runPromise(Effect.flip(run(["linkedin", "inbox"])));
      expect(failure.message).toContain("was closed");
    });
    await Effect.runPromise(run(["linkedin", "inbox"]));
    expect(log()).toEqual(["start a on :7", "end a", "start a on :7"]);
    await Effect.runPromise(browsers.remove("a"));
  });

  it("removes a browser with its profile", async () => {
    const browsers = browsersThat();
    await Effect.runPromise(browsers.runOn("a")(["linkedin", "inbox"]));
    await Effect.runPromise(browsers.remove("a"));
    expect(log()).toEqual(["start a on :7", "end a"]);
    expect(readdirSync(dir())).toEqual([]);
  });

  it("removes the browsers nothing uses, and none a sign-in has open", async () => {
    const browsers = browsersThat();
    for (const id of ["used", "left"]) {
      await Effect.runPromise(browsers.runOn(id)(["linkedin", "inbox"]));
    }
    await inScope(browsers.inFront("signing-in"));
    await Effect.runPromise(browsers.removeUnused(Effect.succeed(new Set(["used"]))));
    expect(readdirSync(dir()).sort()).toEqual(["signing-in", "used"]);
    await Effect.runPromise(browsers.remove("used"));
  });
});
