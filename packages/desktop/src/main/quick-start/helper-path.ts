import { existsSync } from "fs";
import { join } from "path";

/**
 * Where the quick start helper is: in the app's Resources/native when
 * packaged, else where scripts/build-quick-start.mjs put it. Null when it is
 * missing, such as off macOS or without the Swift compiler at build time.
 */
export function quickStartHelperPath(packaged: boolean): string | null {
  const path = packaged
    ? join(process.resourcesPath, "native", "rome-quick-start")
    : join(__dirname, "..", "..", "native", "rome-quick-start");
  return existsSync(path) ? path : null;
}
