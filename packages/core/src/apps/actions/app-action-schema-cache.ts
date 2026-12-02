// Remembers each app action's input schema across boots, so boot can register
// an action from an unchanged bundle without importing its module.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import { createLogger } from "../../logger.js";
import { getAppRuntimeSdkDir } from "../../paths.js";

const log = createLogger("app-action-schema-cache");

const cacheFileSchema = z.object({
  scope: z.string(),
  entries: z.record(
    z.string(),
    z.object({ inputSchema: z.record(z.string(), z.unknown()).nullable() }),
  ),
});

/** The directory of the package named `name` that holds `file`. */
async function packageRoot(file: string, name: string): Promise<string> {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const pkg = await readFile(join(dir, "package.json"), "utf-8").then(JSON.parse, () => null);
    if (pkg?.name === name) return dir;
    if (dirname(dir) === dir) throw new Error(`no ${name} package holds ${file}`);
  }
}

/**
 * The identity a cache file is scoped to: a hash of the app-runtime SDK's
 * shipped files and the version of the zod it resolves. Every installed app
 * resolves `@rome-os/app-runtime` to Rome's own copy, which turns an action's
 * Zod spec into its input schema, so a Rome upgrade that leaves the SDK alone
 * keeps every cached schema. Null, which turns the cache off, when the SDK
 * cannot be read.
 */
export async function appActionSchemaCacheScope(
  sdkDir: string = getAppRuntimeSdkDir(),
): Promise<string | null> {
  try {
    const dist = join(sdkDir, "dist");
    const files = (await readdir(dist, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
    const hash = createHash("sha256");
    for (const file of files) {
      hash
        .update(relative(sdkDir, file))
        .update("\0")
        .update(await readFile(file))
        .update("\0");
    }
    const zodDir = await packageRoot(
      createRequire(join(sdkDir, "package.json")).resolve("zod"),
      "zod",
    );
    const { version } = JSON.parse(await readFile(join(zodDir, "package.json"), "utf-8"));
    return `sdk-${hash.digest("hex").slice(0, 16)}+zod@${version}`;
  } catch (err) {
    log.warn("app action schema cache is off: the app-runtime SDK could not be read", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** What a cache hit knows about an action without importing it. */
export interface CachedActionSchema {
  /** Null for an event-only action, which exposes no input schema. */
  inputSchema: Record<string, unknown> | null;
}

/**
 * Entries are keyed by app id, installed bundle hash, and action name. The
 * bundle hash is content-addressed, so a key never outlives the code it
 * describes. The whole file is dropped when its scope changes, because the SDK
 * that turns an action's Zod spec into its input schema ships with Rome
 * (`appActionSchemaCacheScope`).
 */
export class AppActionSchemaCache {
  private readonly entries: Map<string, CachedActionSchema>;
  private readonly seen = new Set<string>();
  private dirty = false;

  private constructor(
    private readonly path: string,
    private readonly scope: string,
    entries: Map<string, CachedActionSchema>,
  ) {
    this.entries = entries;
  }

  /**
   * Reads the cache file at `path`. Returns null when `scope` is null, so an
   * unknown SDK never trusts a cached schema. A missing, unreadable, or
   * foreign-scope file loads as an empty cache.
   */
  static async load(path: string, scope: string | null): Promise<AppActionSchemaCache | null> {
    if (!scope) return null;
    let entries = new Map<string, CachedActionSchema>();
    try {
      const parsed = cacheFileSchema.safeParse(JSON.parse(await readFile(path, "utf-8")));
      if (parsed.success && parsed.data.scope === scope) {
        entries = new Map(Object.entries(parsed.data.entries));
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("ignoring unreadable app action schema cache", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return new AppActionSchemaCache(path, scope, entries);
  }

  /** Returns null when the app has no installed bundle hash to key on. */
  static key(appId: string, installedHash: string | null, actionName: string): string | null {
    return installedHash ? `${appId}\0${installedHash}\0${actionName}` : null;
  }

  get(key: string): CachedActionSchema | undefined {
    const entry = this.entries.get(key);
    if (entry) this.seen.add(key);
    return entry;
  }

  set(key: string, inputSchema: Record<string, unknown> | undefined): void {
    this.entries.set(key, { inputSchema: inputSchema ?? null });
    this.seen.add(key);
    this.dirty = true;
  }

  /**
   * Writes the entries read or written by this process and drops the rest, so
   * uninstalled and upgraded bundles leave the file. Never throws: a failed
   * write costs the next boot its cache hits, not its correctness.
   */
  async save(): Promise<void> {
    for (const key of this.entries.keys()) {
      if (!this.seen.has(key)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
    if (!this.dirty) return;
    const entries = Object.fromEntries(this.entries);
    try {
      await mkdir(dirname(this.path), { recursive: true });
      // Saves can overlap within one process, so each writes its own temp file.
      const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify({ scope: this.scope, entries }), "utf-8");
      await rename(tmp, this.path);
      this.dirty = false;
    } catch (err) {
      log.warn("failed to save app action schema cache", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
