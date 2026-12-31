import type { GrantValue } from "./grant.js";

// The mapping lives in `@rome/api-types/platform`, where the dashboard reads it
// too. This re-export keeps imports of this path compiling.
export { platformOf } from "@rome/api-types/platform";

/** The domain a Connection's grant names, by which `platformOf` tells the two
 *  platforms of one kind apart. */
export function domainOfGrant(grant: GrantValue | null): string | undefined {
  const material = grant?.credential?.material;
  const domain = material?.kind === "inline" ? material.record.domain : undefined;
  return typeof domain === "string" ? domain : undefined;
}
