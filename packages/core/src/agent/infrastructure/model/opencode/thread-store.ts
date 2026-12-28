import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export interface ThreadRequest {
  /** Private parent-owned directory for one profile, outside any project. */
  root: string;
  workingDir: string;
  /** Non-secret revision of the upstream account and billing route. */
  billingScope: string;
  model: string;
  resume?: string;
}

interface WorkerThread {
  sessionID: string;
  database: string;
  home: string;
  resume: boolean;
}

interface WorkerExit {
  exitCode: number | null;
  /** The worker acknowledged an idle session, empty inbox and a closed SDK host. */
  closed: boolean;
  /** The parent can account for every input and tool effect. */
  settled: boolean;
}

async function syncDirectory(path: string) {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function checkDatabase(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size)
    throw new Error("Missing OpenCode database");
}

/**
 * The parent owns the database for the entire worker lifetime. A failed or
 * uncertain run leaves the thread unavailable, even after the parent restarts.
 * The callback must wait for process exit, not just the last message.
 */
export async function withOpenCodeThread(
  request: ThreadRequest,
  run: (thread: WorkerThread) => Promise<WorkerExit>,
): Promise<void> {
  const { root, workingDir, billingScope, model } = request;
  if (!isAbsolute(root) || !isAbsolute(workingDir) || !billingScope.trim() || !model.trim()) {
    throw new Error("Incomplete OpenCode thread binding");
  }
  const resume = request.resume !== undefined;
  const sessionID = resume ? request.resume : `ses_${randomUUID()}`;
  if (!sessionID || !/^ses_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sessionID)) {
    throw new Error("Invalid OpenCode thread ID");
  }
  const dir = join(root, sessionID);
  const binding = join(dir, "binding.json");
  const idle = join(dir, "idle");
  const home = join(dir, "worker");
  const database = join(home, "session.sqlite");
  const identity = JSON.stringify({
    version: 1,
    sessionID,
    workingDir: await realpath(workingDir),
    billingScope,
    model,
  });
  if (resume) {
    if (
      !(await lstat(dir)).isDirectory() ||
      !(await lstat(home)).isDirectory() ||
      !(await lstat(binding)).isFile() ||
      (await readFile(binding, "utf8")) !== identity
    ) {
      throw new Error("OpenCode thread binding changed");
    }
    await checkDatabase(database);
    // OpenCode may send a request during host creation. Consume the sole
    // permission to open the database before any worker code can run.
    await rmdir(idle).catch((cause: unknown) => {
      throw new Error("OpenCode thread is active or did not close cleanly", { cause });
    });
  } else {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    await writeFile(binding, identity, { flag: "wx", mode: 0o600, flush: true });
    await syncDirectory(root);
  }
  await syncDirectory(dir);
  const exit = await run({ sessionID, database, home, resume });
  if (exit.exitCode !== 0 || exit.closed !== true || exit.settled !== true) {
    throw new Error("OpenCode worker did not finish cleanly");
  }
  await checkDatabase(database);
  await syncDirectory(home);
  await mkdir(idle, { mode: 0o700 });
  await syncDirectory(dir);
}
