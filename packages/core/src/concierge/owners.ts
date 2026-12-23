// Who each Concierge's owner is.

import type { SettingsRepository } from "../db/repositories/settings.js";
import type { VisitorProfilesRepository } from "../access/visitor-profiles.js";
import { type ConciergeOwner, GUARDIAN_OWNER } from "../webchat/owner.js";

const VISITOR_PREFIX = "visitor:";

/** The Rome Cloud account a push for `owner` names: a visitor's, or undefined for the guardian. */
export function recipientOf(owner: ConciergeOwner): string | undefined {
  return owner.startsWith(VISITOR_PREFIX) ? owner.slice(VISITOR_PREFIX.length) : undefined;
}

/** An owner as their Concierge's turns name them. */
export interface OwnerProfile {
  /** `visitor` is a member; `app-visitor` a visitor of one shared app, in their visitor chat. */
  role: "guardian" | "visitor" | "app-visitor";
  name?: string;
  email?: string;
  avatarUrl?: string;
}

export interface ConciergeOwners {
  profileOf(owner: ConciergeOwner): Promise<OwnerProfile>;
}

/** Each owner named by role only. For tests and boot paths without people. */
export const OWNERS_BY_ROLE: ConciergeOwners = {
  profileOf: async (owner) => ({ role: owner === GUARDIAN_OWNER ? "guardian" : "visitor" }),
};

export function createConciergeOwners(deps: {
  settingsRepo: Pick<SettingsRepository, "get">;
  visitorProfiles: Pick<VisitorProfilesRepository, "getMany">;
  /** The guardian's sign-in: its email, which names them until they set a name, and its picture. */
  guardianSeat?: () => Promise<{ email: string | null; avatarUrl: string | null } | undefined>;
}): ConciergeOwners {
  const visitorOf = async (owner: ConciergeOwner) => {
    const accountId = recipientOf(owner);
    if (accountId === undefined) return undefined;
    return (await deps.visitorProfiles.getMany([accountId])).get(accountId);
  };
  return {
    async profileOf(owner) {
      if (owner === GUARDIAN_OWNER) {
        const name = await deps.settingsRepo.get("guardianName");
        const seat = await deps.guardianSeat?.();
        const picture = seat?.avatarUrl ? { avatarUrl: seat.avatarUrl } : {};
        if (typeof name === "string" && name) return { role: "guardian", name, ...picture };
        return { role: "guardian", ...(seat?.email ? { email: seat.email } : {}), ...picture };
      }
      const visitor = await visitorOf(owner);
      return {
        role: "visitor",
        ...(visitor?.email ? { email: visitor.email } : {}),
        ...(visitor?.avatarUrl ? { avatarUrl: visitor.avatarUrl } : {}),
      };
    },
  };
}
