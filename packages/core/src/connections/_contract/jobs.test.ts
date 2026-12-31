import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { CredentialRejected } from "../errors.js";
import { notionId } from "./notion-id.js";
import { Layer } from "./skeleton.js";
import type { Access, Service } from "./service.js";
const person = { prompt: () => Effect.succeed({}), show() {}, redirect: () => Effect.succeed({}), step: <A, E, R>(wait: Effect.Effect<A, E, R>) => wait };
const tool = { name: "send", inputSchema: {} };
function mail(log: string[]) {
  const next: { who: string; expiresAt?: Date; renewable?: boolean } = { who: "yu" };
  const s: Service = {
    id: "gmail", name: "Gmail", agentSummary: "", needsRomeCloud: false,
    signIn: () => Effect.sync((): { access: Access } => ({ access: { credential: { material: { token: next.who }, expiresAt: next.expiresAt ?? "never" }, account: { id: next.who, name: `${next.who}@acme.com` } } })),
    renew: ({ credential: c }) => next.renewable ? Effect.succeed({ material: { token: `${c.material.token}+` }, expiresAt: "never" as const }) : Effect.fail(new CredentialRejected({})),
    revoke: ({ credential: c }) => Effect.sync(() => void log.push(`revoked ${c.material.token}`)),
    tools: [tool], events: [{ name: "new_message", description: "", inputSchema: {} }],
    open: ({ credential: c, connection, broken }) => ({
      callTool: () => Effect.sync(() => (log.push(`sent as ${c.material.token}`), { content: [] })),
      followEvents: () => { log.push(`follow ${connection} ${broken ? "broken" : "in full"}`); return Effect.never; }, close: Effect.void }),
  };
  return { s, next };
}
describe("jobs over the contract", () => {
  it("connects two accounts and sends as the one named", async () => {
    const log: string[] = []; const { s, next } = mail(log); const l = new Layer([s]);
    await l.connect("gmail", person); next.who = "ana"; await l.connect("gmail", person);
    await expect(l.call("gmail", "send", {})).rejects.toThrow("which_account");
    await l.call("gmail", "send", {}, "ana@acme.com"); expect(log).toEqual(["sent as ana"]);
  });
  it("renews without the person, and says to reconnect when it cannot", async () => {
    const log: string[] = []; const { s, next } = mail(log); const l = new Layer([s]);
    Object.assign(next, { expiresAt: new Date(0), renewable: true }); const id = await l.connect("gmail", person);
    await l.call("gmail", "send", {}); expect(log).toEqual(["sent as yu+"]);
    l.held[0]!.credential.expiresAt = new Date(0); next.renewable = false;
    await expect(l.call("gmail", "send", {})).rejects.toThrow("needs_reconnect");
    l.follow(id)!({ wanted: [], syncState: null, save: () => Effect.void }); expect(log.at(-1)).toBe(`follow ${id} broken`);
    next.expiresAt = undefined; expect(await l.connect("gmail", person, { again: id })).toBe(id); expect(l.list()[0]!.state).toBe("working");
  });
  it("adds an account when a reconnect signs in to another", async () => {
    const { s, next } = mail([]); const l = new Layer([s]); const id = await l.connect("gmail", person); next.who = "ana";
    expect(await l.connect("gmail", person, { again: id })).not.toBe(id); expect(l.list()).toHaveLength(2);
  });
  it("disconnects one account and no other", async () => {
    const log: string[] = []; const { s, next } = mail(log); const l = new Layer([s]); const id = await l.connect("gmail", person); next.who = "ana"; await l.connect("gmail", person);
    await l.disconnect(id); expect(log).toEqual(["revoked yu"]); expect(l.list().map((x) => x.account)).toEqual(["ana@acme.com"]);
  });
  it("holds a remote server whose accounts each have tools and no id", async () => {
    const log: string[] = [];
    const s: Service = { id: "mcp-x", name: "Linear", agentSummary: "", needsRomeCloud: false, renew: () => Effect.fail(new CredentialRejected({})),
      signIn: (_p, on) => Effect.sync(() => { const name = on.again?.account.name ?? `acct${on.held().length + 1}`;
        return { access: { credential: { material: {}, expiresAt: "never" as const }, account: { id: null, name } } }; }),
      open: ({ tools = [], address, account }) => ({ listTools: () => Effect.succeed([{ name: `t${account.name}`, inputSchema: {} }]), callTool: (name) => Effect.sync(() => { log.push(`${name} at ${address} known ${tools.some((t) => t.name === name)}`); return { content: [] }; }), close: Effect.void }) };
    const l = new Layer([s]); const id = await l.connect("mcp-x", person, { address: "https://x/1" }); await l.connect("mcp-x", person, { address: "https://x/2" });
    expect(l.tools()).toEqual(["mcp-x:tacct1@acct1", "mcp-x:tacct2@acct2"]);
    expect(await l.connect("mcp-x", person, { again: id })).toBe(id); expect(l.list()).toHaveLength(2);
    await l.call("mcp-x", "tacct1", {}, "acct1");
    await l.connect("mcp-x", person, { again: id, address: "https://moved" }); await l.call("mcp-x", "tacct1", {}, "acct1");
    expect(log).toEqual(["tacct1 at https://x/1 known true", "tacct1 at https://moved known true"]);
  });
  it("saves nothing when the tools of a new account cannot be read", async () => {
    const { s } = mail([]); const l = new Layer([{ ...s, open: (a) => ({ ...s.open!(a), listTools: () => Effect.fail(new CredentialRejected({})) }) }]);
    await expect(l.connect("gmail", person)).rejects.toThrow(); expect(l.list()).toEqual([]);
  });
  it("offers no second account where nobody signs in", async () => {
    const { s } = mail([]); const o = new Layer([{ ...s, signIn: (p, on) => s.signIn(p, on).pipe(Effect.map(({ access }) => ({ access: { ...access, noSignIn: true as const } }))) }]); expect(o.canAdd("gmail")).toBe(true); await o.connect("gmail", person); expect(o.canAdd("gmail")).toBe(false);
  });
  it("hands a service the account it signed in to, also after a renewal", async () => {
    const seen: string[] = []; const { s, next } = mail([]); Object.assign(next, { expiresAt: new Date(0), renewable: true });
    const shop: Service = { ...s, open: (a) => { seen.push(`${a.account.id} ${a.credential.material.token}`); return s.open!(a); } };
    const l = new Layer([shop]); await l.connect("gmail", person); await l.call("gmail", "send", {}); expect(seen.at(-1)).toBe("yu yu+");
  });
  it("shows a sign-in the accounts as they are when it asks", async () => {
    const { s } = mail([]); const counts: number[] = []; let later = () => 0;
    const l = new Layer([{ ...s, signIn: (p, on) => { later = () => on.held().length; counts.push(later()); return s.signIn(p, on); } }]);
    await l.connect("gmail", person); expect([...counts, later()]).toEqual([0, 1]);
  });
  it("leaves a broken account as it was when its sign-in cannot start", async () => {
    const { s } = mail([]); let linked = true; const l = new Layer([{ ...s, signIn: (p, on) => (linked ? s.signIn(p, on) : Effect.fail(new Error("not linked"))) }]); const id = await l.connect("gmail", person);
    linked = false; l.held[0]!.broken = true; await expect(l.connect("gmail", person, { again: id })).rejects.toThrow("not linked"); expect(l.list()).toEqual([{ service: "gmail", account: "yu@acme.com", state: "needs_reconnect" }]);
  });
  it("knows an older Notion account again, and keeps another workspace apart", async () => {
    const now = { lasting: "acme:yu", botId: "b1", name: "Acme (yu)" }; const { s } = mail([]);
    const notion: Service = { ...s, id: "notion", signIn: (_p, on) => Effect.sync(() => ({ access: { credential: { material: { lasting: now.lasting }, expiresAt: "never" as const }, account: { id: notionId(on.held(), now), name: now.name } } })) };
    const l = new Layer([notion]); l.held.push({ connection: "old", service: notion, broken: true, credential: { material: {}, expiresAt: "never" }, account: { id: "b0", name: "Acme (yu)" } });
    expect(await l.connect("notion", person)).toBe("old");
    now.botId = "b9"; expect(await l.connect("notion", person)).toBe("old");
    Object.assign(now, { lasting: "beta:yu", name: "Beta (yu)" }); expect(await l.connect("notion", person, { again: "old" })).not.toBe("old");
  });
});
