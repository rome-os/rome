// Skeleton of the connection layer over the contract: enough to walk every job.
import { Effect, Result } from "effect";
import { CredentialRejected } from "../errors.js";
import type { Held as Account, Person, Service, ServiceClient } from "./service.js";

interface Held extends Account { broken: boolean; tools?: Account["tools"]; address?: string; service: Service; client?: ServiceClient }
export class Layer {
  held: Held[] = []; #n = 0;
  constructor(readonly services: Service[], readonly romeCloud: () => string | null = () => null) {}
  /** Why nobody can sign in now. */
  why = (s: Service) => (s.needsRomeCloud ? this.romeCloud() : null);
  list = () => this.held.map((h) => ({ service: h.service.id, account: h.account.name, state: h.broken ? "needs_reconnect" : "working" }));
  canAdd(id: string) { const s = this.#s(id); const own = this.held.filter((h) => h.service === s); return !this.why(s) && !(own.length && s.romesOwnAccount) && !own.some((h) => h.noSignIn); }
  #s = (id: string) => this.services.find((s) => s.id === id)!;
  async connect(id: string, person: Person, on: { again?: string; address?: string } = {}) {
    const service = this.#s(id);
    const why = this.why(service); if (why) throw new Error(why);
    if (!on.again && !this.canAdd(id)) throw new Error("there is one already");
    const again = this.held.find((h) => h.connection === on.again);
    const address = on.address ?? again?.address;
    const { access } = await Effect.runPromise(Effect.scoped(service.signIn(person, { ...(again ? { again } : {}), held: () => this.held.filter((h) => h.service === service), address })));
    const connection = `c${++this.#n}`;
    const list = service.open?.({ ...access, address, connection, broken: false }).listTools; const tools = list && (await Effect.runPromise(list()));
    // The sign-in decides the account; one whose id Rome never learned is the one reconnected.
    const own = this.held.filter((h) => h.service === service);
    const same = (access.account.id !== null && own.find((h) => h.account.id === access.account.id)) || (again && (again.account.id === null || access.account.id === null) ? again : undefined);
    if (same) { Object.assign(same, access, { address, tools, broken: false, client: undefined }); return same.connection; }
    const h: Held = { ...access, address, tools, connection, service, broken: false }; this.held.push(h); return h.connection;
  }
  #meant(service: string, account?: string) {
    const all = this.held.filter((h) => h.service.id === service && (account === undefined || h.account.name === account));
    if (all.length !== 1) throw new Error(all.length ? "which_account" : "not_connected");
    return all[0]!;
  }
  tools = () => this.held.flatMap((h) => (h.tools ?? h.service.tools ?? []).map((t) => `${h.service.id}:${t.name}@${h.account.name}`));
  async call(service: string, tool: string, args: Record<string, unknown>, account?: string) {
    const h = this.#meant(service, account);
    if (h.broken) throw new Error("needs_reconnect");
    if (h.credential.expiresAt !== "never" && h.credential.expiresAt.getTime() <= Date.now()) await this.#renew(h);
    h.client ??= h.service.open!(h);
    const r = await Effect.runPromise(Effect.result(h.client.callTool(tool, args)));
    if (Result.isSuccess(r)) return r.success;
    if (r.failure instanceof CredentialRejected) await this.#renew(h);
    throw r.failure;
  }
  async #renew(h: Held) {
    const r = await Effect.runPromise(Effect.result(h.service.renew(h)));
    if (Result.isSuccess(r)) { h.credential = { scopes: h.credential.scopes, ...r.success }; h.client = undefined; }
    else { h.broken = true; throw new Error("needs_reconnect"); }
  }
  follow(id: string) { const h = this.held.find((x) => x.connection === id)!; return h.service.open?.(h).followEvents; }
  async disconnect(id: string) { const h = this.held.find((x) => x.connection === id)!; await Effect.runPromise(h.service.revoke?.(h) ?? Effect.void); this.held = this.held.filter((x) => x !== h); }
}
