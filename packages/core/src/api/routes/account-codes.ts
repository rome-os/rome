// A signed-in person asks for a code, which they then send to Rome in a direct
// message from the account they want added. Vocabulary:
// docs/design/identity.md.

import type { AccountCodeIssued, AccountCodeNoPerson } from "@rome/api-types";
import { Hono } from "hono";
import { currentSessionActor } from "../../access/session-actor.js";
import { sessionPerson } from "../../access/session-person.js";
import {
  ACCOUNT_CODE_LIFETIME_MS,
  accountCodeContext,
  accountCodeIssued,
} from "../../identity/application/account-codes.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import type { ApiDeps } from "../deps.js";

/** `POST /account-codes`, for the guardian and members alike. Answers
 *  `{ code, expiresInSeconds }`. `now` is the clock codes expire by. */
export function accountCodesRoutes(
  deps: Pick<ApiDeps, "db">,
  now: () => Date = () => new Date(),
): Hono {
  const app = new Hono();
  const codes = accountCodeContext(deps.db, now);

  app.post("/account-codes", async (c) => {
    const actor = await currentSessionActor();
    if (!actor || actor.kind === "anonymous") return c.json({ error: "Sign in first" }, 401);
    // Only the person's own browser asks: not an agent's shell acting as the
    // guardian's seat, and not another site posting with their cookie.
    if (actor.kind === "guardian" && actor.via !== "cookie") {
      return c.json({ error: "Ask from a signed-in browser" }, 403);
    }
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const personId = await sessionPerson(deps.db, actor);
    if (!personId) {
      return c.json(
        {
          error: "This sign-in belongs to no person",
          code: "no_person",
        } satisfies AccountCodeNoPerson,
        403,
      );
    }
    const { code } = await accountCodeIssued(codes, personId);
    return c.json({
      code,
      expiresInSeconds: ACCOUNT_CODE_LIFETIME_MS / 1000,
    } satisfies AccountCodeIssued);
  });

  return app;
}
