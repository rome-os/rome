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

/** The Rome mark the box shows, the tray's template image. Null when missing. */
export function quickStartLogoPath(packaged: boolean): string | null {
  const path = packaged
    ? join(process.resourcesPath, "tray", "trayTemplate@2x.png")
    : join(__dirname, "..", "..", "build", "tray", "trayTemplate@2x.png");
  return existsSync(path) ? path : null;
}
