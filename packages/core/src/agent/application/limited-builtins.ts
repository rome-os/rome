// Which builtin calls a turn with limited tools may make. Contract:
// docs/design/access.md.

import { lookup } from "node:dns/promises";
import { realpath } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Builtins that reach nothing of this Rome's: they run in any turn. Claude
 * loads Rome's own tools through ToolSearch, and each is checked when called,
 * and hands a turn's answer in an output schema back through StructuredOutput.
 */
const OPEN_BUILTINS = new Set(["WebSearch", "TodoWrite", "ToolSearch", "StructuredOutput"]);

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
 * Why a turn with limited tools may not make this call, or null when it may.
 * Rome's own tools check the turn themselves and never reach here; any other
 * tool does, another MCP server's included. The turn may search the web, keep
 * its plan, read a file sent in its own chat, and fetch a public page;
 * anything else is refused.
 */
export async function limitedBuiltinRefusal(
  tool: string,
  input: unknown,
  context: LimitedBuiltinsContext,
): Promise<string | null> {
  if (OPEN_BUILTINS.has(tool)) return null;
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
  // The fetch resolves the name again, so one that changes in between is not
  // caught: an accepted limit.
  return (await publicAddressesOf(String(url), addressesOf)) ? null : refused;
}

/**
 * The addresses of the host `url` names, or null when any of them is this
 * machine or its network, or there are none.
 */
export async function publicAddressesOf(
  url: string,
  addressesOf: (host: string) => Promise<string[]> = systemAddressesOf,
): Promise<string[] | null> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
  if (isInternalName(host)) return null;
  if (isIP(host)) return isInternalAddress(host) ? null : [host];
  // A name that resolves to this machine or its network is refused like the
  // address itself.
  const addresses = await addressesOf(host).catch(() => [] as string[]);
  return addresses.length > 0 && !addresses.some(isInternalAddress) ? addresses : null;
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

/** This machine, private networks and link-local addresses. A mapped IPv4
 *  address, such as `::ffff:7f00:1`, matches its IPv4 range. */
const INTERNAL = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  INTERNAL.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  INTERNAL.addSubnet(network, prefix, "ipv6");
}

/** Whether `address` is this machine, a private network, or link-local. */
export function isInternalAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return INTERNAL.check(address, family === 4 ? "ipv4" : "ipv6");
}
