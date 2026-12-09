import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { isRecord } from "@rome-os/node-core";
import { writePrivateJson } from "@rome-os/node-core/storage";

const SESSION_COOKIE = "rome_node_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;
const RATE_LIMIT_FREE_ATTEMPTS = 5;
const RATE_LIMIT_BASE_COOLDOWN_MS = 30_000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 15 * 60_000;
const RATE_LIMIT_DECAY_MS = 30 * 60_000;
const RATE_LIMIT_MAX_KEYS = 1024;
const AUTH_FILE_NAME = "web-auth.json";
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1 };
export const MIN_PASSWORD_LENGTH = 6;
export const MAX_PASSWORD_LENGTH = 256;
export const DEFAULT_SETUP_WINDOW_MS = 10 * 60 * 1000;

interface RateLimitState {
  failures: number;
  inFlight: number;
  lockedUntil: number;
  lastFailureAt: number;
}

export type PasswordSource = "none" | "setup" | "file" | "env";

interface StoredPasswordRecord {
  version: 1;
  salt: string;
  hash: string;
}

interface ActivePassword {
  salt: Buffer;
  hash: Buffer;
}

export interface WebAuthOptions {
  host: string;
  configDirectory?: string;
  password?: string;
  allowedSetupHosts?: readonly string[];
  now?: () => number;
  monotonicNow?: () => number;
  setupWindowMs?: number;
}

export interface AuthSetupWindow {
  expired: boolean;
  remainingMs: number;
  expiresAt: string;
}

type SetupResult =
  | { status: "ok"; sessionId: string }
  | { status: "expired" }
  | { status: "conflict" };

type RateLimitReservation =
  | {
      allowed: true;
      finish(outcome: "success" | "failure" | "abort"): void;
    }
  | {
      allowed: false;
      retryAfterSeconds: number;
    };

export interface WebAuth {
  readonly authRequired: boolean;
  readonly passwordSource: PasswordSource;
  readonly canRemovePassword: boolean;
  readonly setupWindow: AuthSetupWindow | null;
  isLoopbackRequest(req: IncomingMessage): boolean;
  isTrustedHost(req: IncomingMessage): boolean;
  isAuthenticated(req: IncomingMessage): boolean;
  checkSameOrigin(req: IncomingMessage): boolean;
  reserveLoginAttempt(remoteAddress: string): RateLimitReservation;
  verifyPassword(candidate: string): Promise<boolean>;
  completeSetup(newPassword: string): Promise<SetupResult>;
  setPassword(newPassword: string): Promise<string>;
  removePassword(): Promise<void>;
  createSession(): string;
  clearSession(req: IncomingMessage): void;
  sessionCookieHeader(sessionId: string, secure: boolean): string;
  clearSessionCookieHeader(secure: boolean): string;
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const ip = address.trim().replace(/^\[(.+)\]$/, "$1");
  const family = isIP(ip);
  return family !== 0 && loopback.check(ip, family === 6 ? "ipv6" : "ipv4");
}

export function isLoopbackHost(host: string): boolean {
  return host.trim().toLowerCase() === "localhost" || isLoopbackAddress(host);
}

export function hasDuplicateHostHeader(req: IncomingMessage): boolean {
  return (req.headersDistinct?.host?.length ?? 0) > 1;
}

function parseHostHeader(
  hostHeader: string | undefined,
): { hostname: string; port: number | null } | null {
  if (typeof hostHeader !== "string" || hostHeader !== hostHeader.trim()) return null;
  const ipv6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(hostHeader);
  const match = ipv6 ?? /^([a-z0-9_.-]+)(?::(\d{1,5}))?$/i.exec(hostHeader);
  if (!match?.[1]) return null;

  const hostname = match[1].toLowerCase();
  const port = match[2] === undefined ? null : Number(match[2]);
  if (port !== null && (port < 1 || port > 65535)) return null;
  if (ipv6) {
    if (isIP(hostname) !== 6) return null;
  } else {
    const dnsName = hostname.replace(/\.$/, "");
    if (
      isIP(dnsName) !== 4 &&
      (dnsName.length > 253 ||
        /^[\d.]+$/.test(dnsName) ||
        !dnsName
          .split(".")
          .every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)))
    ) {
      return null;
    }
  }
  return { hostname, port };
}

function normalizeSetupHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

export function parseAllowedSetupHosts(raw: string | undefined): string[] {
  const hosts = new Set<string>();
  for (const value of raw?.split(",") ?? []) {
    const entry = value.trim();
    const parsed = parseHostHeader(isIP(entry) === 6 ? `[${entry}]` : entry);
    if (parsed) hosts.add(normalizeSetupHostname(parsed.hostname));
  }
  return [...hosts];
}

export function resolveSetupWindowMs(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_SETUP_WINDOW_MS;
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

async function hashPassword(password: string): Promise<ActivePassword> {
  const salt = randomBytes(16);
  const hash = await deriveKey(password, salt);
  return { salt, hash };
}

function parseStoredPassword(raw: unknown): ActivePassword | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  if (typeof raw.salt !== "string" || typeof raw.hash !== "string") return null;
  if (!/^[0-9a-f]{32}$/i.test(raw.salt) || !/^[0-9a-f]{128}$/i.test(raw.hash)) return null;
  const salt = Buffer.from(raw.salt, "hex");
  const hash = Buffer.from(raw.hash, "hex");
  if (salt.byteLength !== 16 || hash.byteLength !== SCRYPT_KEY_LENGTH) return null;
  return { salt, hash };
}

function storedPasswordRecord(password: ActivePassword): StoredPasswordRecord {
  return {
    version: 1,
    salt: password.salt.toString("hex"),
    hash: password.hash.toString("hex"),
  };
}

export function validateNewPassword(candidate: unknown): string | null {
  if (typeof candidate !== "string") return "Password must be a string.";
  if (candidate.trim().length === 0) return "Password cannot be empty or whitespace only.";
  if (candidate.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (candidate.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

function isLoopbackHostHeader(value: string | undefined): boolean {
  const host = parseHostHeader(value);
  return host !== null && isLoopbackHost(host.hostname);
}

function hasOnlyLoopbackForwardedHops(header: string | string[]): boolean {
  // Require a parseable client address for every hop. An unknown or obfuscated address proves no locality.
  const value = Array.isArray(header) ? header.join(",") : header;
  return value.split(",").every((hop) => {
    let found = false;
    for (const pair of hop.split(";")) {
      const match = /^([\w!#$%&'*+.^`|~-]+)=([\w!#$%&'*+.^`|~-]+|"[^"\\\x00-\x1f]*")$/.exec(
        pair.trim(),
      );
      if (!match) return false;
      const key = match[1].toLowerCase();
      const value = match[2].replace(/^"|"$/g, "");
      if (key === "host" && !isLoopbackHostHeader(value)) return false;
      if (key !== "for") continue;
      const address = parseHostHeader(value);
      if (found || !address || !isLoopbackAddress(address.hostname)) return false;
      found = true;
    }
    return found;
  });
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if ("encrypted" in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted)) {
    return true;
  }
  const forwarded = req.headers["x-forwarded-proto"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0]?.trim().toLowerCase() === "https";
  }
  return false;
}

export async function createWebAuth(options: WebAuthOptions): Promise<WebAuth> {
  const wallNow = options.now ?? (() => Date.now());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const bindIsLoopback = isLoopbackHost(options.host);
  const authPath = options.configDirectory ? join(options.configDirectory, AUTH_FILE_NAME) : null;
  const envPassword = options.password?.trim() ? options.password : undefined;
  const allowedSetupHosts = new Set(options.allowedSetupHosts?.map(normalizeSetupHostname));

  let passwordSource: PasswordSource = "none";
  let activePassword: ActivePassword | null = null;
  let setupInFlight = false;
  let setupExpired = false;

  if (envPassword !== undefined) {
    activePassword = await hashPassword(envPassword);
    passwordSource = "env";
  } else if (authPath) {
    let rawText: string | null = null;
    try {
      rawText = await readFile(authPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(
          `Failed to read Web UI password file (${authPath}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (rawText !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error(
          `Web UI password file (${authPath}) is corrupted. Repair or remove it, or set ROME_NODE_UI_PASSWORD.`,
        );
      }
      const stored = parseStoredPassword(parsed);
      if (!stored) {
        throw new Error(
          `Web UI password file (${authPath}) has an invalid format. Repair or remove it, or set ROME_NODE_UI_PASSWORD.`,
        );
      }
      activePassword = stored;
      passwordSource = "file";
    }
  }

  if (passwordSource === "none" && !bindIsLoopback) {
    passwordSource = "setup";
  }
  const setupWindowMs = resolveSetupWindowMs(options.setupWindowMs);
  let setupStartedWallAt = passwordSource === "setup" ? wallNow() : 0;
  let setupStartedMonoAt = passwordSource === "setup" ? monotonicNow() : null;

  function setupRemainingMs(): number {
    if (setupStartedMonoAt === null || setupExpired) return 0;
    const elapsed = Math.max(0, monotonicNow() - setupStartedMonoAt);
    if (elapsed >= setupWindowMs) {
      setupExpired = true;
      return 0;
    }
    return Math.max(1, Math.min(setupWindowMs, Math.ceil(setupWindowMs - elapsed)));
  }

  function isSetupExpired(): boolean {
    return setupRemainingMs() === 0;
  }

  const sessions = new Map<string, number>();
  const rateLimits = new Map<string, RateLimitState>();

  function pruneSessions(currentTime: number): void {
    for (const [id, expiresAt] of sessions) {
      if (expiresAt <= currentTime) sessions.delete(id);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  }

  function pruneRateLimits(currentTime: number): void {
    for (const [key, state] of rateLimits) {
      if (
        state.inFlight === 0 &&
        currentTime >= state.lockedUntil &&
        currentTime - state.lastFailureAt >= RATE_LIMIT_DECAY_MS
      ) {
        rateLimits.delete(key);
      }
    }
    while (rateLimits.size >= RATE_LIMIT_MAX_KEYS) {
      const oldest = rateLimits.keys().next().value;
      if (oldest === undefined) break;
      const candidate = rateLimits.get(oldest);
      if (candidate && candidate.inFlight > 0) break;
      rateLimits.delete(oldest);
    }
  }

  function isLoopbackRequest(req: IncomingMessage): boolean {
    if (hasDuplicateHostHeader(req)) return false;
    if (!isLoopbackAddress(req.socket.localAddress)) return false;
    if (!isLoopbackAddress(req.socket.remoteAddress)) return false;

    if (!isLoopbackHostHeader(req.headers.host)) return false;

    const forwardedHost = req.headers["x-forwarded-host"];
    if (forwardedHost !== undefined) {
      const hosts = Array.isArray(forwardedHost) ? forwardedHost.join(",") : forwardedHost;
      if (!hosts.split(",").every((host) => isLoopbackHostHeader(host.trim()))) return false;
    }

    const forwardedFor = req.headers["x-forwarded-for"];
    if (forwardedFor !== undefined) {
      const raw = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
      const hops = raw.split(",").map((part) => part.trim());
      if (hops.length === 0 || !hops.every((hop) => hop !== "" && isLoopbackAddress(hop)))
        return false;
    }

    const forwarded = req.headers.forwarded;
    if (forwarded !== undefined && !hasOnlyLoopbackForwardedHops(forwarded)) return false;
    const realIp = req.headers["x-real-ip"];
    if (
      realIp !== undefined &&
      (typeof realIp !== "string" || !isIP(realIp) || !isLoopbackAddress(realIp))
    )
      return false;
    return true;
  }

  function isTrustedSetupHostname(hostname: string): boolean {
    const normalized = normalizeSetupHostname(hostname);
    return (
      normalized === "localhost" ||
      normalized.endsWith(".localhost") ||
      isIP(hostname) !== 0 ||
      allowedSetupHosts.has(normalized)
    );
  }

  function isTrustedHost(req: IncomingMessage): boolean {
    if (passwordSource === "none") return bindIsLoopback && isLoopbackRequest(req);
    if (passwordSource !== "setup") return true;
    if (hasDuplicateHostHeader(req)) return false;
    const host = parseHostHeader(req.headers.host);
    if (host === null || !isTrustedSetupHostname(host.hostname)) return false;

    const forwardedHost = req.headers["x-forwarded-host"];
    if (typeof forwardedHost === "string" && forwardedHost.trim() !== "") {
      for (const [index, hop] of forwardedHost.split(",").entries()) {
        const value = hop.trim();
        if (index > 0 && value === "") continue;
        const parsed = parseHostHeader(value);
        if (parsed === null || !isTrustedSetupHostname(parsed.hostname)) return false;
      }
    }
    return true;
  }

  async function verifyPassword(candidate: string): Promise<boolean> {
    if (passwordSource === "none") return true;
    if (!activePassword || !candidate) return false;
    const derived = await deriveKey(candidate, activePassword.salt);
    return timingSafeEqual(derived, activePassword.hash);
  }

  function isAuthenticated(req: IncomingMessage): boolean {
    if (passwordSource === "none") return isTrustedHost(req);
    if (passwordSource === "setup") return false;
    const sessionId = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!sessionId) return false;
    const currentTime = wallNow();
    const expiresAt = sessions.get(sessionId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= currentTime) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function checkSameOrigin(req: IncomingMessage): boolean {
    if (hasDuplicateHostHeader(req)) return false;
    if (!isTrustedHost(req)) return false;
    const host = parseHostHeader(req.headers.host);
    if (host === null) return false;
    const fetchSite = req.headers["sec-fetch-site"];
    if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
      return false;
    }
    const origin = req.headers.origin;
    if (typeof origin !== "string") return true;
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
      if (passwordSource === "none" && !isLoopbackHost(parsedOrigin.hostname)) return false;
      const originHostname = parsedOrigin.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const hostHostname =
        isIP(host.hostname) === 6
          ? new URL(`http://[${host.hostname}]`).hostname.slice(1, -1)
          : host.hostname;
      const defaultPort = parsedOrigin.protocol === "https:" ? 443 : 80;
      const originPort = parsedOrigin.port ? Number(parsedOrigin.port) : defaultPort;
      return originHostname === hostHostname && originPort === (host.port ?? defaultPort);
    } catch {
      return false;
    }
  }

  function reserveLoginAttempt(remoteAddress: string): RateLimitReservation {
    const key = remoteAddress || "unknown";
    const currentTime = wallNow();
    let state = rateLimits.get(key);
    if (
      state &&
      state.inFlight === 0 &&
      state.failures > 0 &&
      currentTime >= state.lockedUntil &&
      currentTime - state.lastFailureAt >= RATE_LIMIT_DECAY_MS
    ) {
      rateLimits.delete(key);
      state = undefined;
    }

    if (state && currentTime < state.lockedUntil) {
      const retryAfterSeconds = Math.max(1, Math.ceil((state.lockedUntil - currentTime) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    const failuresSoFar = state?.failures ?? 0;
    const active = state?.inFlight ?? 0;
    const maxConcurrent =
      failuresSoFar < RATE_LIMIT_FREE_ATTEMPTS ? RATE_LIMIT_FREE_ATTEMPTS - failuresSoFar : 1;
    if (active >= maxConcurrent) {
      return { allowed: false, retryAfterSeconds: 1 };
    }

    if (!state) {
      pruneRateLimits(currentTime);
      state = { failures: 0, inFlight: 0, lockedUntil: 0, lastFailureAt: 0 };
      rateLimits.set(key, state);
    }
    const trackedState = state;
    trackedState.inFlight += 1;

    let finished = false;
    return {
      allowed: true,
      finish(outcome: "success" | "failure" | "abort") {
        if (finished) return;
        finished = true;
        trackedState.inFlight = Math.max(0, trackedState.inFlight - 1);

        if (outcome === "success") {
          trackedState.failures = 0;
          trackedState.lockedUntil = 0;
          trackedState.lastFailureAt = 0;
          if (trackedState.inFlight === 0) {
            rateLimits.delete(key);
          }
          return;
        }

        if (outcome === "failure") {
          const failTime = wallNow();
          trackedState.failures += 1;
          trackedState.lastFailureAt = failTime;
          if (trackedState.failures >= RATE_LIMIT_FREE_ATTEMPTS) {
            const exponent = Math.min(trackedState.failures - RATE_LIMIT_FREE_ATTEMPTS, 10);
            const cooldownMs = Math.min(
              RATE_LIMIT_MAX_COOLDOWN_MS,
              RATE_LIMIT_BASE_COOLDOWN_MS * 2 ** exponent,
            );
            trackedState.lockedUntil = Math.max(trackedState.lockedUntil, failTime + cooldownMs);
          }
          return;
        }

        if (trackedState.inFlight === 0 && trackedState.failures === 0) {
          rateLimits.delete(key);
        }
      },
    };
  }

  function createSession(): string {
    const currentTime = wallNow();
    pruneSessions(currentTime);
    const id = randomBytes(32).toString("base64url");
    sessions.set(id, currentTime + SESSION_TTL_MS);
    return id;
  }

  function activateFilePassword(next: ActivePassword): string {
    activePassword = next;
    passwordSource = "file";
    setupStartedMonoAt = null;
    setupStartedWallAt = 0;
    setupExpired = false;
    sessions.clear();
    return createSession();
  }

  async function completeSetup(newPassword: string): Promise<SetupResult> {
    if (passwordSource !== "setup" || setupStartedMonoAt === null || setupInFlight) {
      return { status: "conflict" };
    }
    if (isSetupExpired()) return { status: "expired" };
    // Hold the reservation across hashing and the file write so only one setup can finish.
    setupInFlight = true;
    try {
      if (passwordSource !== "setup" || setupStartedMonoAt === null) return { status: "conflict" };
      if (isSetupExpired()) return { status: "expired" };
      if (!authPath) {
        throw new Error("Configuration directory is not available for password storage.");
      }
      const next = await hashPassword(newPassword);
      if (isSetupExpired()) return { status: "expired" };
      const record = storedPasswordRecord(next);
      await writePrivateJson(authPath, record);
      const sessionId = activateFilePassword(next);
      return { status: "ok", sessionId };
    } finally {
      setupInFlight = false;
    }
  }

  async function setPassword(newPassword: string): Promise<string> {
    if (!authPath) {
      throw new Error("Configuration directory is not available for password storage.");
    }
    const next = await hashPassword(newPassword);
    await writePrivateJson(authPath, storedPasswordRecord(next));
    return activateFilePassword(next);
  }

  async function removePassword(): Promise<void> {
    if (!authPath) {
      throw new Error("Configuration directory is not available for password storage.");
    }
    if (!bindIsLoopback) {
      throw new Error("Password cannot be removed on a non-loopback bind.");
    }
    await rm(authPath, { force: true });
    activePassword = null;
    passwordSource = "none";
    sessions.clear();
  }

  function clearSession(req: IncomingMessage): void {
    const sessionId = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (sessionId) sessions.delete(sessionId);
  }

  function sessionCookieHeader(sessionId: string, secure: boolean): string {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function clearSessionCookieHeader(secure: boolean): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
  }

  return {
    get authRequired() {
      return passwordSource !== "none";
    },
    get passwordSource() {
      return passwordSource;
    },
    get canRemovePassword() {
      return bindIsLoopback;
    },
    get setupWindow() {
      if (passwordSource !== "setup") return null;
      const remainingMs = setupRemainingMs();
      return {
        expired: remainingMs === 0,
        remainingMs,
        expiresAt: new Date(setupStartedWallAt + setupWindowMs).toISOString(),
      };
    },
    isLoopbackRequest,
    isTrustedHost,
    isAuthenticated,
    checkSameOrigin,
    reserveLoginAttempt,
    verifyPassword,
    completeSetup,
    setPassword,
    removePassword,
    createSession,
    clearSession,
    sessionCookieHeader,
    clearSessionCookieHeader,
  };
}
