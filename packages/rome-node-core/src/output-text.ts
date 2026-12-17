// Turns a program's output bytes into text for an exec result.
// Contract: docs/rome-node.md, "exec" (text mode).
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { platform } from "node:os";

/** TextDecoder labels of the Windows code pages a console can use. Others have no decoder. */
const CODE_PAGES: Record<number, string> = {
  866: "ibm866",
  874: "windows-874",
  932: "shift_jis",
  936: "gbk",
  949: "euc-kr",
  950: "big5",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  54936: "gb18030",
};

/**
 * The decoder for the code page that `chcp` prints, or null when it names none or one
 * TextDecoder cannot read. `chcp` prints the number last in the system language:
 * "Active code page: 936" or "活动代码页: 936".
 */
export function codePageDecoder(chcpOutput: string): TextDecoder | null {
  const label = CODE_PAGES[Number(/(\d+)\D*$/.exec(chcpOutput)?.[1])];
  if (!label) return null;
  try {
    return new TextDecoder(label);
  } catch {
    // A Node built without full ICU has only UTF-8 and UTF-16 decoders.
    return null;
  }
}

/**
 * Valid UTF-8 decodes as UTF-8. Other bytes decode with `fallback`, or as UTF-8 with U+FFFD.
 * Each secret becomes "[redacted]". Never changes `data`.
 */
export function decodeOutput(data: Buffer, fallback: TextDecoder | null, secrets: string[] = []) {
  const decoder = isUtf8(data) ? null : fallback;
  const decode = (part: Buffer) => (decoder ? decoder.decode(part) : part.toString("utf8"));
  const needles = secrets.filter(Boolean).map((secret) => Buffer.from(secret));
  // Cut at each secret's bytes before decoding. In a double-byte code page a lead byte right
  // before a secret would take the secret's first character, and the decoded text would no
  // longer contain the secret.
  const redacted = (part: Buffer, [needle, ...rest]: Buffer[]): string => {
    if (!needle) return decode(part);
    const pieces: string[] = [];
    let from = 0;
    for (let at = part.indexOf(needle); at !== -1; at = part.indexOf(needle, from)) {
      pieces.push(redacted(part.subarray(from, at), rest));
      from = at + needle.length;
    }
    pieces.push(redacted(part.subarray(from), rest));
    return pieces.join("[redacted]");
  };
  return redacted(data, needles);
}

let consoleDecoder: Promise<TextDecoder | null> | undefined;

/**
 * The decoder for this computer's console code page, or null when it is not Windows or the
 * code page is unknown. Windows console programs such as cmd write in that code page, GBK on
 * Chinese Windows, not UTF-8. The first call runs `chcp` in a console like the one exec gives a
 * program. Later calls reuse its answer, unless `chcp` failed: then the next call asks again.
 */
function consoleOutputDecoder(): Promise<TextDecoder | null> {
  if (platform() !== "win32") return Promise.resolve(null);
  consoleDecoder ??= new Promise((resolve) => {
    execFile(
      "chcp.com",
      { windowsHide: true, encoding: "latin1", timeout: 5000 },
      (error, stdout) => {
        if (error) consoleDecoder = undefined;
        resolve(error ? null : codePageDecoder(stdout));
      },
    );
  });
  return consoleDecoder;
}

/**
 * Output text for an exec result, each secret replaced by "[redacted]": UTF-8, or this
 * computer's console code page when not UTF-8. Never changes `data`.
 */
export async function outputText(data: Buffer, secrets: string[] = []): Promise<string> {
  return decodeOutput(data, isUtf8(data) ? null : await consoleOutputDecoder(), secrets);
}
