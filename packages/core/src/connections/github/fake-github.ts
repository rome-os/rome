// GitHub's webhook API, as the account's `call` tool answers it, for tests.

import type { ActionResult } from "../../apps/actions/types.js";
import type { HttpCall } from "../http-call.js";

export interface FakeHook {
  id: number;
  active?: boolean;
  events: string[];
  config: { url: string; secret?: string };
}

/** One target's webhooks. `refuse` answers a call in GitHub's place. */
export function fakeGithub(initial: Omit<FakeHook, "id">[] = []) {
  const hooks: FakeHook[] = initial.map((hook, index) => ({ id: index + 1, ...hook }));
  let nextId = hooks.length + 1;
  const calls: string[] = [];
  const github = {
    hooks,
    calls,
    refuse: (_call: HttpCall): { status: number; data: unknown } | undefined => undefined,
    async call(call: HttpCall): Promise<ActionResult> {
      const { method = "GET", path } = call;
      calls.push(`${method} ${path}`);
      const answer = (status: number, data: unknown): ActionResult => ({
        status: "ok",
        data: { status, data: structuredClone(data), headers: {} },
      });
      const refused = github.refuse(call);
      if (refused) return answer(refused.status, refused.data);
      const [, id] = /\/hooks\/(\d+)$/.exec(path) ?? [];
      const index = hooks.findIndex((hook) => hook.id === Number(id));
      if (id && index < 0) return answer(404, { message: "Not Found" });
      switch (method) {
        case "POST": {
          const hook = { id: nextId++, ...(call.body as Omit<FakeHook, "id">) };
          hooks.push(hook);
          return answer(201, hook);
        }
        case "PATCH":
          Object.assign(hooks[index], call.body);
          return answer(200, hooks[index]);
        case "DELETE":
          hooks.splice(index, 1);
          return answer(204, "");
      }
      if (!path.includes("/hooks"))
        return answer(200, { full_name: "Acme/Widgets", login: "Acme" });
      const query = new URL(path, "https://api.github.test").searchParams;
      const size = Number(query.get("per_page"));
      const from = (Number(query.get("page")) - 1) * size;
      return answer(200, hooks.slice(from, from + size));
    },
  };
  return github;
}
