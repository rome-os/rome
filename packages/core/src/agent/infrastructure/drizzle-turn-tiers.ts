// The tier each turn ran at, as `turn_tiers` keeps it. Contract:
// docs/design/access.md.

import { eq } from "drizzle-orm";
import type { DrizzleDb } from "../../db/index.js";
import { turnTiers } from "../../db/schema/system.js";
import type { TurnTierRecords } from "../domain/turn-tier.js";
import { isTurnTier } from "../domain/turn-tier.js";

export function drizzleTurnTiers(db: DrizzleDb): TurnTierRecords {
  return {
    tierOf(turnId) {
      const row = db
        .select({ tier: turnTiers.tier })
        .from(turnTiers)
        .where(eq(turnTiers.turnId, turnId))
        .get();
      return isTurnTier(row?.tier) ? row.tier : null;
    },
    record({ turnId, sessionId, tier }) {
      // Written once: a turn's tier never changes after it starts.
      db.insert(turnTiers)
        .values({ turnId, sessionId, tier, createdAt: new Date() })
        .onConflictDoNothing()
        .run();
    },
  };
}
