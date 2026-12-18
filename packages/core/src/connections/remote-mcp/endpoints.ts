import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { RemoteMcpTools } from "./tools.js";

const endpoints = z
  .array(
    z.strictObject({
      name: z.string(),
      url: z.string(),
      bearer: z.string().optional(),
    }),
  )
  .max(16);

/** The operator supplies an instance-wide connection list. Keep endpoints
 * and credentials out of the process environment and startup diagnostics. */
export async function loadRemoteMcpTools(file?: string) {
  const tools = new RemoteMcpTools();
  if (file === undefined) return tools;
  try {
    if (!isAbsolute(file)) throw new Error();
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 256 * 1024 || (stat.mode & 0o077) !== 0) throw new Error();
      const buffer = Buffer.alloc(256 * 1024 + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset === buffer.length) throw new Error();
      for (const server of endpoints.parse(JSON.parse(buffer.toString("utf8", 0, offset))))
        tools.connect(server);
    } finally {
      await handle.close();
    }
    return tools;
  } catch {
    throw new Error(
      "Cannot load ROME_REMOTE_MCP_FILE. Check the absolute path, private file permissions, and server entries.",
    );
  }
}
