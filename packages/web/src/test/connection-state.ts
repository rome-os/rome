import type { ApiConnection, ApiConnectionStatus, GrantState } from "@/lib/connections-api";

/** A fixture connection's state, derived from its grants the way core derives
 *  it: broken while a grant is degraded, working once every grant is
 *  authorized, and null otherwise. */
export function stateOfGrants(grants: Record<string, GrantState>): ApiConnection["state"] {
  const states = Object.values(grants);
  if (states.includes("degraded")) return "broken";
  return states.every((state) => state === "authorized") ? "working" : null;
}

/** The status core answers for a fixture connection with nothing more to say
 *  than its state: working, broken because the platform refused the access,
 *  or none while it has no access. */
export function statusOfState(state: ApiConnection["state"]): ApiConnectionStatus | null {
  if (state === "working") return { state: "working" };
  if (state === "broken") return { state: "broken", reason: "access-refused" };
  return null;
}
