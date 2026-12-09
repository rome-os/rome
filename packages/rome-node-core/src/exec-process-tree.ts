import { execFile, type ChildProcess } from "node:child_process";
import { join } from "node:path";

function signalPid(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return signal === 0;
    throw error;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0, child?: ChildProcess): boolean {
  // Once the leader is reaped, a live process with its PID means the ID has been reused.
  if ((!child || child.exitCode !== null || child.signalCode !== null) && signalPid(pid, 0))
    return false;
  // Descendants that start their own process group or session (for example with setsid) escape.
  return signalPid(-pid, signal);
}

function terminateTree(pid: number, child?: ChildProcess): Promise<void> {
  // A group gone or reused at SIGTERM is not ours to kill later, even once its new leader exits.
  let owned = true;
  if (process.platform === "win32") {
    if (child && child.exitCode === null && child.signalCode === null) {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      // A stalled taskkill must not outlast the grace period, or shutdown can lose the end record.
      execFile(
        taskkill,
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 1000 },
        (error) => {
          if (error) child.kill();
        },
      );
    }
  } else {
    owned = signalGroup(pid, "SIGTERM", child);
  }
  return new Promise((resolve) => {
    setTimeout(() => {
      if (process.platform !== "win32" && owned) signalGroup(pid, "SIGKILL", child);
      // A descendant that inherited the pipes would delay `close` past the host's 3 s shutdown
      // bound, and the interrupted end record would be lost.
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      resolve();
    }, 1000);
  });
}

interface ExecTree {
  pid: number;
  child?: ChildProcess;
  poll?: NodeJS.Timeout;
  stopping?: boolean;
}

/** Owns exec process trees for one connection, including background work that outlives a reply. */
export class ExecProcessTrees {
  private readonly trees = new Set<ExecTree>();
  private readonly onExit = () => {
    // An explicit process.exit() skips the grace timer and all asynchronous shutdown work.
    for (const { pid, child } of this.trees) signalGroup(pid, "SIGKILL", child);
  };

  add(child: ChildProcess) {
    const { pid } = child;
    if (pid === undefined) return;
    if (process.platform !== "win32" && !this.trees.size) process.once("exit", this.onExit);
    const tree: ExecTree = { pid, child };
    this.trees.add(tree);
    child.once("close", () => {
      tree.child = undefined;
      if (tree.stopping) return;
      if (process.platform === "win32" || !signalGroup(pid, 0)) {
        this.forget(tree);
        return;
      }
      // Release the group ID when the last descendant exits. The OS can reuse it.
      tree.poll = setInterval(() => {
        if (!signalGroup(pid, 0)) this.forget(tree);
      }, 1000).unref();
    });
  }

  private forget(tree: ExecTree) {
    clearInterval(tree.poll);
    this.trees.delete(tree);
    if (!this.trees.size) process.off("exit", this.onExit);
  }

  async terminate() {
    const pending = [];
    for (const tree of this.trees) {
      if (tree.stopping) continue;
      tree.stopping = true;
      clearInterval(tree.poll);
      pending.push(terminateTree(tree.pid, tree.child).finally(() => this.forget(tree)));
    }
    await Promise.all(pending);
  }
}
