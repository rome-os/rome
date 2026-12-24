// GitHub and the gateway of Rome's GitHub App, as `fetch` reaches them, for tests. What
// happens on a repository is posted wherever a webhook or a follow says.

import { createHmac } from "node:crypto";

export interface FakeHook {
  id: number;
  active?: boolean;
  events: string[];
  config: { url: string; secret?: string };
}

export interface Post {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export const GATEWAY = "https://github.gateway.test";

const REPOSITORIES = ["Acme/Web", "Acme/Api"];

export function fakeGithub() {
  /** Each target's webhooks, by its path in lower case, such as `/repos/acme/web`. */
  const hooks = new Map<string, FakeHook[]>();
  const app = {
    /** Repositories that Rome's GitHub App is installed on, as GitHub spells them. */
    installed: [...REPOSITORIES],
    follows: new Set<string>(),
    deposit: { url: "", secret: "" },
    /** GitHub's id of each repository. */
    ids: new Map(REPOSITORIES.map((repo, index) => [repo, index + 1])),
    renamed(from: string, to: string) {
      app.installed.splice(app.installed.indexOf(from), 1, to);
      app.ids.set(to, app.ids.get(from)!);
    },
  };
  const calls: string[] = [];
  const tokens: (string | null)[] = [];
  let lastId = 0;
  const hooksOf = (path: string) => {
    const key = path.toLowerCase();
    if (!hooks.has(key)) hooks.set(key, []);
    return hooks.get(key)!;
  };

  const gateway = (method: string, body: Record<string, string>) => {
    const repo = app.installed.find((each) => each.toLowerCase() === body.repo.toLowerCase());
    if (method === "DELETE")
      return Response.json({ removed: app.follows.delete(body.repo.toLowerCase()) });
    if (!repo)
      return Response.json(
        { error: "not_installed", installUrl: "https://github.test/install" },
        { status: 404 },
      );
    app.follows.add(repo.toLowerCase());
    app.deposit = { url: body.depositUrl, secret: body.depositSecret };
    return Response.json({ repo, repositoryId: app.ids.get(repo) });
  };

  const api = (method: string, url: URL, body: Omit<FakeHook, "id">) => {
    const [, target, id] = /^(.*?)(?:\/hooks(?:\/(\d+))?)?$/.exec(url.pathname)!;
    if (!url.pathname.includes("/hooks"))
      return Response.json({ full_name: "Acme/Web", login: "Acme" });
    const there = hooksOf(target);
    const index = there.findIndex((hook) => hook.id === Number(id));
    if (id && index < 0) return Response.json({ message: "Not Found" }, { status: 404 });
    if (body?.events?.includes("nonsense"))
      return Response.json(
        { message: "Validation Failed", errors: [{ message: "nonsense is not an event" }] },
        { status: 422 },
      );
    if (method === "POST") {
      there.push({ id: ++lastId, ...body });
      return Response.json(there.at(-1), { status: 201 });
    }
    if (method === "PATCH") return Response.json(Object.assign(there[index], body));
    if (method === "DELETE") {
      there.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    const size = Number(url.searchParams.get("per_page"));
    const from = (Number(url.searchParams.get("page")) - 1) * size;
    return Response.json(there.slice(from, from + size));
  };

  const github = {
    hooksOf,
    app,
    /** Every call, as `METHOD /path`. */
    calls,
    tokens,
    addHook(target: string, url: string, events: string[], secret?: string) {
      hooksOf(target).push({ id: ++lastId, active: true, events, config: { url, secret } });
    },
    /** Answers a call in GitHub's place. A throw is an answer that was lost. */
    instead: (_call: string): Response | undefined => undefined,
    /** As `instead`, once the call was carried out. */
    after: (_call: string): Response | undefined => undefined,
    fetch: async (input: URL | string, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      const call = `${method} ${url.pathname}`;
      calls.push(call);
      tokens.push(new Headers(init.headers).get("authorization"));
      const refused = github.instead(call);
      if (refused) return refused;
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const answer = url.origin === GATEWAY ? gateway(method, body) : api(method, url, body);
      return github.after(call) ?? answer;
    },
    /** What is posted when `event` happens on `repo`. */
    happens(
      repo: string,
      event: string,
      id: string,
      { repository, ...payload }: { repository?: object; [field: string]: unknown } = {},
    ): Post[] {
      const body = new TextEncoder().encode(
        JSON.stringify({ ...payload, repository: { full_name: repo, ...repository } }),
      );
      const post = (url: string, secret = "", headers = {}): Post => ({
        url,
        body,
        headers: {
          "X-GitHub-Event": event,
          "X-GitHub-Delivery": id,
          "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
          ...headers,
        },
      });
      const viaApp = app.follows.has(repo.toLowerCase())
        ? [post(app.deposit.url, app.deposit.secret, { "x-rome-github-app": "1" })]
        : [];
      return [`/repos/${repo}`, `/orgs/${repo.split("/")[0]}`]
        .flatMap(hooksOf)
        .filter(
          ({ active, events }) =>
            active !== false && (events.includes(event) || events.includes("*")),
        )
        .map(({ id: hook, config }) =>
          post(config.url, config.secret, { "X-GitHub-Hook-ID": String(hook) }),
        )
        .concat(viaApp);
    },
  };
  return github;
}
