import { traceArchiveRelativePath } from "./trace-archive-paths.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";
import type {
  ArchiveManifest,
  TraceArchive,
  TraceArchivesRepository,
} from "../db/repositories/trace-archives.js";
import { getCoreRoot, getProfileDir } from "../paths.js";
import { createLogger } from "../logger.js";
import type { ArchiveFile, ArchiveWorkerInput } from "./trace-archive-worker.js";
import { TraceArchiveStorage } from "./trace-archive-storage.js";

const log = createLogger("trace-archive");
function failureReason(error: unknown): string {
  return error instanceof Error && error.message.startsWith("Trace archive ")
    ? error.message
    : error instanceof Error
      ? error.name
      : "unknown";
}
class ArchiveStorageFailure extends Error {
  constructor(error: unknown) {
    super(failureReason(error));
  }
}
const PENDING_LIMIT = 5_000_000_000;

export function traceArchiveFile(root: string, sessionId: string, archiveId: string): string {
  return join(root, traceArchiveRelativePath(sessionId, archiveId));
}

class ArchiveWorkerClient {
  private worker?: Worker;
  async run(input: ArchiveWorkerInput): Promise<ArchiveFile | null> {
    if (!this.worker) {
      const core = getCoreRoot();
      const source = join(core, "src/webchat/trace-archive-worker.ts");
      const entry =
        process.env.ROME_DOCKER_APP_CODE_MODE !== "compiled" && existsSync(source)
          ? source
          : join(core, "dist/webchat/trace-archive-worker.js");
      // Node 24 strips this worker's TS types. Do not inherit tsx/rstest loaders or debug flags.
      this.worker = new Worker(entry, { workerData: { persistent: true }, execArgv: [] });
    }
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      const onMessage = (message: { result?: ArchiveFile | null; error?: string }) => {
        cleanup();
        if (message.error) reject(new Error(message.error));
        else resolve(message.result ?? null);
      };
      const onError = (error: Error) => {
        cleanup();
        this.worker = undefined;
        reject(error);
      };
      const onExit = (code: number) => onError(new Error(`Trace export worker exited (${code})`));
      const cleanup = () => {
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      worker.once("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      worker.postMessage(input);
    });
  }
  async close() {
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
  }
}

export async function runArchiveWorker(input: ArchiveWorkerInput): Promise<ArchiveFile | null> {
  const worker = new ArchiveWorkerClient();
  try {
    return await worker.run(input);
  } finally {
    await worker.close();
  }
}

export interface ArchivePassStats {
  sessions: number;
  bytesExported: number;
  bytesUploaded: number;
  bytesDeleted: number;
  rowsDeleted: number;
  maxBatchMs: number;
  failures: number;
}

export class TraceArchiver {
  private readonly root: string;
  private readonly storage: TraceArchiveStorage;
  private serial: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private exporter = new ArchiveWorkerClient();
  constructor(
    private readonly options: {
      repo: TraceArchivesRepository;
      root?: string;
      storage: TraceArchiveStorage;
      identity?: () => { accountId: string; instanceId: string } | undefined;
      isRunning?: (sessionId: string) => boolean;
      /** Runs before a session's turns are marked, while its heavy blocks still exist. */
      beforePrune?: (sessionId: string) => Promise<void>;
      now?: () => Date;
      worker?: typeof runArchiveWorker;
      onPass?: (stats: ArchivePassStats & { at: string; pendingBytes: number }) => Promise<void>;
    },
  ) {
    this.root = options.root ?? join(getProfileDir(), "archives/traces");
    this.storage = options.storage;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    // Passes run one at a time.
    const next = this.serial.then(run);
    this.serial = next.catch(() => {});
    return next;
  }
  stop(): Promise<void> {
    this.stopped = true;
    this.storage.stop();
    // Stored state resumes after restart. A native SQLite read must not delay shutdown.
    void this.exporter.close().catch(() => {});
    return Promise.resolve();
  }
  private now() {
    return this.options.now?.() ?? new Date();
  }
  private worker(input: ArchiveWorkerInput) {
    return (this.options.worker ?? this.exporter.run.bind(this.exporter))(input);
  }
  private file(row: TraceArchive) {
    return traceArchiveFile(this.root, row.sessionId, row.id);
  }

  private async discard(row: TraceArchive) {
    await rm(this.file(row), { force: true });
    await rm(`${this.file(row)}.tmp`, { force: true });
    // Rome never deletes an uploaded archive. An unused copy stays until Rome Cloud deletes the account.
    this.options.repo.remove(row.id);
  }

  private async resume(row: TraceArchive, stats: ArchivePassStats, exported?: ArchiveFile) {
    const repo = this.options.repo;
    if (!repo.get(row.id)) return;
    if (row.status === "discarded") {
      await this.discard(row);
      return;
    }
    let manifest: ArchiveManifest;
    if (row.status === "exported") {
      const file = this.file(row);
      if (!existsSync(file)) {
        repo.update(row.id, { status: "discarded" });
        await this.discard({ ...row, status: "discarded" });
        return;
      }
      const data = exported ?? (await this.worker({ action: "verify", file }));
      if (
        !data ||
        data.manifest.archiveId !== row.id ||
        data.manifest.sessionId !== row.sessionId ||
        (row.sha256 && row.sha256 !== data.sha256)
      )
        throw new Error("Archive verification failed");
      manifest = data.manifest;
      repo.update(row.id, {
        bytes: data.bytes,
        sha256: data.sha256,
        blockCount: manifest.blockCount,
        messageCount: manifest.messageIds.length,
        manifest: JSON.stringify(manifest),
      });
      const location = await this.storage.store(file, data).catch((error) => {
        throw new ArchiveStorageFailure(error);
      });
      repo.update(row.id, {
        status: "stored",
        storedAt: this.now(),
        location: location ?? `local:${traceArchiveRelativePath(row.sessionId, row.id)}`,
      });
      if (location) {
        stats.bytesUploaded += data.bytes;
        await rm(file, { force: true });
      }
    } else {
      if (!row.manifest) throw new Error("Stored archive missing manifest");
      manifest = JSON.parse(row.manifest) as ArchiveManifest;
      if (row.location.startsWith("local:")) {
        const verified = await this.worker({ action: "verify", file: this.file(row) });
        if (
          !verified ||
          verified.sha256 !== row.sha256 ||
          verified.manifest.archiveId !== row.id ||
          verified.manifest.sessionId !== row.sessionId
        ) {
          throw new Error("Trace archive stored local verification failed");
        }
      }
    }
    await this.options.beforePrune?.(row.sessionId);
    if (!repo.mark(row.id, manifest, this.now(), this.options.isRunning?.(row.sessionId))) {
      const current = repo.get(row.id);
      if (current?.status === "discarded") await this.discard(current);
      return;
    }
    while (!this.stopped) {
      if (repo.get(row.id)?.status !== "stored") return;
      const batch = repo.pruneBatch(row.id);
      stats.bytesDeleted += batch.bytes;
      stats.rowsDeleted += batch.rows;
      stats.maxBatchMs = Math.max(stats.maxBatchMs, batch.durationMs);
      if (!batch.rows) {
        // Also handles a crash between storing the location and unlinking the staging file.
        if (repo.get(row.id)?.location.startsWith("s3:")) await rm(this.file(row), { force: true });
        repo.update(row.id, { status: "pruned", prunedAt: this.now() });
        stats.sessions++;
        return;
      }
      await setImmediate();
    }
  }

  /**
   * Uploads archives kept on this disk, such as those pruned while a hosted
   * Rome could not reach Cloud storage, and removes each local copy once Cloud
   * confirms it. A Rome that is not Cloud-hosted keeps them.
   */
  private async uploadLocal(stats: ArchivePassStats) {
    const repo = this.options.repo;
    if (!this.storage.mayUpload()) return;
    for (const row of repo.listLocalPruned()) {
      // Verifying reads the whole file, so stop as soon as this Rome is known to be local.
      if (this.stopped || !this.storage.mayUpload()) return;
      const file = this.file(row);
      if (!existsSync(file)) continue;
      // A damaged copy must not block the healthy ones after it; it stays on disk.
      const data = await this.worker({ action: "verify", file }).catch(() => null);
      if (!data || data.sha256 !== row.sha256 || data.manifest.archiveId !== row.id) {
        log.warn("trace archive local copy failed verification", { archiveId: row.id });
        continue;
      }
      const location = await this.storage.store(file, data).catch((error) => {
        throw new ArchiveStorageFailure(error);
      });
      if (!location) return;
      repo.update(row.id, { location });
      stats.bytesUploaded += data.bytes;
      await rm(file, { force: true });
      await setImmediate();
    }
  }

  runPass(): Promise<ArchivePassStats> {
    return this.enqueue(async () => {
      try {
        const stats: ArchivePassStats = {
          sessions: 0,
          bytesExported: 0,
          bytesUploaded: 0,
          bytesDeleted: 0,
          rowsDeleted: 0,
          maxBatchMs: 0,
          failures: 0,
        };
        const started = performance.now();
        const repo = this.options.repo;
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        const failedSessions = new Set<string>();
        let storageUnavailable = false;
        let lowDiskLogged = false;
        for (const row of repo.listPending()) {
          if (this.stopped) break;
          try {
            await this.resume(row, stats);
          } catch (error) {
            stats.failures++;
            failedSessions.add(row.sessionId);
            if (error instanceof ArchiveStorageFailure) storageUnavailable = true;
            log.warn("trace archive resume will retry", {
              archiveId: row.id,
              reason: failureReason(error),
            });
            if (storageUnavailable) break;
          }
        }
        for (const candidate of repo.candidates(this.now())) {
          if (this.stopped || storageUnavailable || repo.pendingBytes() >= PENDING_LIMIT) break;
          if (
            failedSessions.has(candidate.sessionId) ||
            this.options.isRunning?.(candidate.sessionId)
          )
            continue;
          const id = randomUUID();
          const createdAt = this.now();
          const file = traceArchiveFile(this.root, candidate.sessionId, id);
          repo.insert({
            id,
            sessionId: candidate.sessionId,
            status: "exported",
            location: `local:${traceArchiveRelativePath(candidate.sessionId, id)}`,
            bytes: 0,
            sha256: "",
            blockCount: 0,
            messageCount: 0,
            createdAt,
          });
          try {
            const data = await this.worker({
              action: "export",
              file,
              dbPath: repo.sqlite.name,
              sessionId: candidate.sessionId,
              archiveId: id,
              createdAt: createdAt.toISOString(),
              identity: this.options.identity?.(),
            });
            if (!data) {
              log.warn("trace archive export skipped: no valid trace rows", {
                sessionId: candidate.sessionId,
              });
              repo.update(id, { status: "discarded" });
              await this.discard(repo.get(id)!);
              continue;
            }
            stats.bytesExported += data.bytes;
            repo.update(id, {
              bytes: data.bytes,
              sha256: data.sha256,
              blockCount: data.manifest.blockCount,
              messageCount: data.manifest.messageIds.length,
              manifest: JSON.stringify(data.manifest),
            });
            const row = repo.get(id)!;
            await this.resume(row, stats, data);
          } catch (error) {
            stats.failures++;
            if (error instanceof Error && error.message === "Trace archive low disk") {
              await this.discard(repo.get(id)!);
              if (!lowDiskLogged) log.warn("trace archive sessions skipped for low disk");
              lowDiskLogged = true;
              continue;
            }
            log.warn("trace archive will retry", { archiveId: id, reason: failureReason(error) });
            if (error instanceof ArchiveStorageFailure) break;
          }
          await setImmediate();
        }
        // After new archiving, so a stuck backlog cannot starve it.
        if (!storageUnavailable && !this.stopped) {
          try {
            await this.uploadLocal(stats);
          } catch (error) {
            stats.failures++;
            log.warn("trace archive upload of local copies will retry", {
              reason: failureReason(error),
            });
          }
        }
        log.info("trace archive pass completed", {
          ...stats,
          durationMs: performance.now() - started,
          pendingBytes: repo.pendingBytes(),
        });
        await this.options.onPass?.({
          ...stats,
          at: this.now().toISOString(),
          pendingBytes: repo.pendingBytes(),
        });
        return stats;
      } finally {
        await this.exporter.close();
      }
    });
  }
}
