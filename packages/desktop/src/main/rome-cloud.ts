import { app } from "electron";

/** Points an unpackaged build at another Rome Cloud, such as staging. */
export const ROME_CLOUD_ORIGIN_ENV = "ROME_DESKTOP_PANTHEON_ORIGIN";

const ROME_CLOUD_PRODUCTION_ORIGIN = "https://romeos.cc";

/**
 * The Rome Cloud origin this build signs in to, lists instances from, and
 * connects this computer through. A packaged build always uses production:
 * whoever launches it must not choose where its credential goes.
 */
export function resolveRomeCloudOrigin(isPackaged: boolean, raw: string | undefined): string {
  return (!isPackaged && raw?.trim()) || ROME_CLOUD_PRODUCTION_ORIGIN;
}

export function romeCloudOrigin(): string {
  return resolveRomeCloudOrigin(app.isPackaged, process.env[ROME_CLOUD_ORIGIN_ENV]);
}
