import type { MembersResponse } from "@rome/api-types/members";
import { Hono } from "hono";
import { listMembers, memberContext } from "../../access/application/members.js";
import type { ApiDeps } from "../deps.js";

export function membersRoutes(deps: Pick<ApiDeps, "db">): Hono {
  const app = new Hono();

  app.get("/members", async (c) => {
    const members = await listMembers(memberContext(deps.db));
    const body: MembersResponse = {
      members: members.map(({ person, role, accounts }) => ({
        personId: person.id,
        name: person.name,
        avatarUrl: person.avatarUrl,
        role,
        accounts: accounts.map(({ platform, accountId }) => ({ platform, accountId })),
      })),
    };
    return c.json(body);
  });

  return app;
}
