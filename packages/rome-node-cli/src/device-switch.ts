import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { readHostConfig } from "./host-config.js";

type SwitchState = Pick<
  ReturnType<typeof readHostConfig>,
  "executionEnabled" | "executionGeneration" | "diagnostic"
>;

export function connectWithDeviceSwitch(
  path: string,
  signal: AbortSignal,
  onState: (state: SwitchState) => void,
  connect: (
    enabled: boolean,
    signal: AbortSignal,
    executionEnabled: () => boolean,
  ) => Promise<void>,
) {
  let current: SwitchState | undefined;
  let active: AbortController | undefined;
  let changed = false;
  let connection: Promise<void> | undefined;
  function readSwitch() {
    const next = readHostConfig(path);
    const replaceConnection =
      current?.executionEnabled !== next.executionEnabled ||
      current.executionGeneration !== next.executionGeneration;
    if (replaceConnection || current?.diagnostic !== next.diagnostic) {
      current = next;
      // Let queued helper calls send their refusal through the promise chain before this socket closes.
      const previous = active;
      if (replaceConnection && previous) {
        changed = true;
        setImmediate(() => previous.abort());
      }
      onState(next);
    }
    return next.executionEnabled;
  }

  let watcher: FSWatcher | undefined;
  try {
    const filename = basename(path);
    watcher = watch(dirname(path), { persistent: false }, (_event, changedFile) => {
      if (changedFile === null || changedFile === filename) readSwitch();
    });
    watcher.on("error", () => watcher?.close());
  } catch {
    // The directory may not exist yet. Polling also covers filesystems without watch support.
  }
  const poll = setInterval(readSwitch, 500);
  poll.unref();
  const closeObserver = () => {
    clearInterval(poll);
    watcher?.close();
  };
  const stop = () => {
    closeObserver();
    active?.abort();
  };
  signal.addEventListener("abort", stop, { once: true });
  async function run() {
    try {
      while (!signal.aborted) {
        const enabled = readSwitch();
        const controller = new AbortController();
        active = controller;
        changed = false;
        try {
          connection = connect(
            enabled,
            controller.signal,
            () => readSwitch() && !changed && !controller.signal.aborted,
          );
          await connection;
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          active = undefined;
          connection = undefined;
        }
        // A mode change aborts just this connection. Drain it before starting the next responder.
        if (!controller.signal.aborted) break;
      }
    } finally {
      signal.removeEventListener("abort", stop);
      closeObserver();
    }
  }
  return {
    run: run(),
    async refresh() {
      readSwitch();
      // A local switch write completes after work on the old connection has stopped.
      if (changed) await connection?.catch(() => {});
    },
  };
}
