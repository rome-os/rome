// Which builtin calls a turn with limited tools may make. Contract:
// docs/design/access.md.

import { lookup } from "node:dns/promises";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";

/** Builtins that reach nothing of this Rome's: they run in any turn. */
const OPEN_BUILTINS = new Set(["WebSearch", "TodoWrite"]);

/** What the policy needs to know of where the turn runs. */
export interface LimitedBuiltinsContext {
  /** The folder the files people sent in this chat are saved in, which the
   *  turn may read. Absent, it reads no file. */
  attachmentDir?: string;
  /** Every address `host` resolves to. Defaults to the system's resolver. */
  addressesOf?: (host: string) => Promise<string[]>;
}

const NO_SHELL =
  "Refused: a turn a community account or an outside event started has no shell and reads or writes no files. Say in one short line that you can't do that here.";

/**
 * Why a turn with limited tools may not make this builtin call, or null when
 * it may. A Rome tool (`mcp__…`) checks its own turn and passes here. It may
 * search the web, keep its plan, read a file sent in its own chat, and fetch
 * a public page; anything else is refused, the shell and file writes first.
 */
export async function limitedBuiltinRefusal(
  tool: string,
  input: unknown,
  context: LimitedBuiltinsContext,
): Promise<string | null> {
  if (tool.startsWith("mcp__") || OPEN_BUILTINS.has(tool)) return null;
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (tool === "Read") return readRefusal(args.file_path, context.attachmentDir);
  if (tool === "WebFetch") {
    return fetchRefusal(args.url, context.addressesOf ?? systemAddressesOf);
  }
  return NO_SHELL;
}

async function readRefusal(
  path: unknown,
  attachmentDir: string | undefined,
): Promise<string | null> {
  const refused = "Refused: in this turn you may read only a file someone sent in this chat.";
  if (typeof path !== "string" || !isAbsolute(path) || !attachmentDir) return refused;
  // Both sides resolved, so neither `..` nor a link leaves the folder.
  const [file, folder] = await Promise.all([
    realpath(resolve(path)).catch(() => null),
    realpath(attachmentDir).catch(() => null),
  ]);
  if (!file || !folder) return refused;
  const inside = relative(folder, file);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? null : refused;
}

async function fetchRefusal(
  url: unknown,
  addressesOf: (host: string) => Promise<string[]>,
): Promise<string | null> {
  const refused =
    "Refused: in this turn you may fetch only a public page, never this machine or its network.";
  let host: string;
  try {
    host = new URL(String(url)).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return refused;
  }
  if (isInternalName(host)) return refused;
  if (isIP(host)) return isInternalAddress(host) ? refused : null;
  // A name that resolves to this machine or its network is refused like the
  // address itself. The fetch resolves it again, so a name that changes in
  // between is not caught: an accepted limit.
  const addresses = await addressesOf(host).catch(() => [] as string[]);
  if (addresses.length === 0) return refused;
  return addresses.some(isInternalAddress) ? refused : null;
}

async function systemAddressesOf(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
}

function isInternalName(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (!host.includes(".") && !host.includes(":"))
  );
}

/** Whether `address` is this machine, a private network, or link-local. */
export function isInternalAddress(address: string): boolean {
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (isIP(v4) === 4) {
    const [a = 0, b = 0] = v4.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const v6 = address.toLowerCase();
  return (
    v6 === "::" ||
    v6 === "::1" ||
    v6.startsWith("fc") ||
    v6.startsWith("fd") ||
    v6.startsWith("fe8") ||
    v6.startsWith("fe9") ||
    v6.startsWith("fea") ||
    v6.startsWith("feb")
  );
}
