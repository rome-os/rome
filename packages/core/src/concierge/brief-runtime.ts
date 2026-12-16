import { randomUUID } from "node:crypto";
import type { ConciergeBriefsRepository, BriefLease } from "../db/repositories/concierge-briefs.js";
import {
  briefCandidates,
  briefFactKey,
  briefPrompt,
  renderBrief,
  validateBriefDraft,
  type BriefCandidate,
  type BriefContext,
  type BriefDraftItem,
} from "./brief.js";

export interface BriefRuntimeDeps {
  repository: ConciergeBriefsRepository;
  mainChat(owner: string): Promise<string>;
  collect(context: BriefContext): Promise<BriefCandidate[]>;
  turn(chatId: string, prompt: string, runId: string): Promise<boolean>;
  deliver(chatId: string, text: string, messageId: string): Promise<string>;
  messageExists(chatId: string, messageId: string): Promise<boolean>;
  now?: () => number;
}
interface BriefScope {
  lease: BriefLease;
  context: BriefContext;
  chatId: string;
  candidates: BriefCandidate[];
  published: boolean;
  itemCount: number;
}

/** One shared publication queue checks actual delivery, across immediate and scheduled exits. */
export class ConciergeBriefRuntime {
  private readonly scopes = new Map<string, BriefScope>();
  private readonly publications = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private deps: BriefRuntimeDeps) {
    this.now = deps.now ?? Date.now;
  }

  private async collect(context: BriefContext): Promise<BriefCandidate[]> {
    const observations = await this.deps.repository.observations(
      context.owner,
      new Date(context.now - 14 * 86_400_000),
    );
    return (await this.deps.collect(context)).map((item) => ({
      ...item,
      firstObservedAt: observations.get(briefFactKey(item)) ?? item.firstObservedAt,
    }));
  }

  async run(context: BriefContext): Promise<{ items: number; ran: boolean }> {
    const at = new Date(this.now());
    const lease = await this.deps.repository.reserve(
      {
        runKey: JSON.stringify([context.owner, context.localDate, context.slot]),
        owner: context.owner,
        slot: context.slot,
        localDate: context.localDate,
      },
      at,
    );
    if (!lease) return { items: 0, ran: false };
    let scope: BriefScope | undefined;
    try {
      if (lease.draft?.length && lease.chatId && lease.messageId) {
        if (await this.deps.messageExists(lease.chatId, lease.messageId)) {
          await this.deps.repository.stage(lease, lease.draft, lease.chatId, lease.messageId, at);
          if (!(await this.deps.repository.published(lease, "brief", at)))
            throw new Error("Could not recover sent brief");
          return { items: lease.draft.length, ran: false };
        }
        const fresh = await this.collect(context);
        const told = await this.deps.repository.told(
          context.owner,
          new Date(context.now - 30 * 86_400_000),
        );
        const eligible = briefCandidates(fresh, context, told);
        const keys = new Set(eligible.map(briefFactKey));
        const items = lease.draft.filter((item) => keys.has(briefFactKey(item)));
        const text = renderBrief(items, eligible);
        await this.deps.repository.stage(lease, items, lease.chatId, lease.messageId, at);
        if (text !== null) {
          const id = await this.deps.deliver(lease.chatId, text, lease.messageId);
          if (id !== lease.messageId || !(await this.deps.repository.published(lease, "brief", at)))
            throw new Error("Could not confirm recovered brief");
        }
        return { items: items.length, ran: false };
      }
      const pool = await this.collect(context);
      await this.deps.repository.seen(
        lease,
        pool.map(({ id, fingerprint, firstObservedAt }) => ({ id, fingerprint, firstObservedAt })),
        at,
      );
      const told = await this.deps.repository.told(
        context.owner,
        new Date(context.now - 30 * 86_400_000),
      );
      const candidates = briefCandidates(pool, context, told);
      const chatId = await this.deps.mainChat(context.owner);
      if (!candidates.length) {
        await this.deps.repository.stage(lease, [], chatId, "", at);
        return { items: 0, ran: false };
      }
      scope = { lease, context, chatId, candidates, published: false, itemCount: 0 };
      this.scopes.set(lease.id, scope);
      const ran = await this.deps.turn(chatId, briefPrompt(candidates, context), lease.id);
      if (!ran || !scope.published)
        throw new Error("Brief ended before a validated publication or explicit silence");
      return { items: scope.itemCount, ran: true };
    } catch (error) {
      if (!scope?.published) await this.deps.repository.failed(lease, new Date(this.now()));
      throw error;
    } finally {
      this.scopes.delete(lease.id);
    }
  }

  private async inOwnerQueue<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const previous = this.publications.get(owner) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.publications.set(owner, next);
    try {
      return await next;
    } finally {
      if (this.publications.get(owner) === next) this.publications.delete(owner);
    }
  }

  async publish(
    runId: string,
    chatId: string,
    draft: unknown,
    send: (text: string, messageId: string) => Promise<string>,
  ): Promise<{ items: number; messageId?: string }> {
    const scope = this.scopes.get(runId);
    if (!scope || scope.chatId !== chatId)
      throw new Error("No brief publication for this chat and turn");
    return this.inOwnerQueue(scope.context.owner, async () => {
      if (scope.published) throw new Error("This brief already published or chose silence");
      const selected = validateBriefDraft(draft, scope.candidates);
      const context = { ...scope.context, now: this.now() };
      const fresh = await this.collect(context);
      const told = await this.deps.repository.told(
        context.owner,
        new Date(context.now - 30 * 86_400_000),
      );
      const allowed = briefCandidates(fresh, context, told);
      const keys = new Set(allowed.map(briefFactKey));
      const items = selected.filter((item) => keys.has(briefFactKey(item)));
      const text = renderBrief(items, allowed);
      const messageId = `brief:${randomUUID()}`;
      if (
        !(await this.deps.repository.stage(
          scope.lease,
          items,
          chatId,
          messageId,
          new Date(context.now),
        ))
      )
        throw new Error("Brief lease changed before publication");
      if (text !== null) {
        const sent = await send(text, messageId);
        if (sent !== messageId)
          throw new Error("Brief publisher did not preserve the staged message id");
        if (!(await this.deps.repository.published(scope.lease, "brief", new Date(this.now()))))
          throw new Error("Could not confirm brief publication");
      }
      scope.published = true;
      scope.itemCount = items.length;
      return { items: items.length, ...(text !== null ? { messageId } : {}) };
    });
  }
}
