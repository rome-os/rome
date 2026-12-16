import { createLogger } from "../logger.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { MAX_IMPORTANT_LINES } from "./alerts.js";
import { randomUUID } from "node:crypto";
import type { ConciergeBriefsRepository, BriefLease } from "../db/repositories/concierge-briefs.js";
import {
  briefCandidates,
  briefFactKey,
  briefPrompt,
  renderBrief,
  validateBriefDraft,
  validateDeadlineRisks,
  type BriefCandidate,
  type BriefContext,
  type BriefDraftItem,
} from "./brief.js";

const log = createLogger("concierge-brief");

export interface BriefRuntimeDeps {
  repository: ConciergeBriefsRepository;
  mainChat(owner: string): Promise<string>;
  collect(context: BriefContext): Promise<BriefCandidate[]>;
  turn(chatId: string, prompt: string, runId: string, context: BriefContext): Promise<boolean>;
  deliver(chatId: string, text: string, messageId: string, context?: BriefContext): Promise<string>;
  messageExists(chatId: string, messageId: string): Promise<boolean>;
  onPublished?(context: BriefContext, items: BriefDraftItem[]): Promise<void>;
  canPublish?(context: BriefContext): Promise<boolean>;
  now?: () => number;
}
interface BriefScope {
  lease: BriefLease;
  context: BriefContext;
  chatId: string;
  candidates: BriefCandidate[];
  published: boolean;
  itemCount: number;
  superseded?: boolean;
}

/** One shared publication queue checks actual delivery, across immediate and scheduled exits. */
export class ConciergeBriefRuntime {
  private readonly outsideAction = AsyncLocalStorage.snapshot();
  private readonly scopes = new Map<string, BriefScope>();
  private readonly publications = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private deps: BriefRuntimeDeps) {
    this.now = deps.now ?? Date.now;
  }

  private async collect(context: BriefContext): Promise<BriefCandidate[]> {
    return this.deps.collect(context);
  }

  async run(
    context: BriefContext,
    options: { chatId?: string; runKey?: string; candidateIds?: ReadonlySet<string> } = {},
  ): Promise<{ items: number; ran: boolean }> {
    return this.outsideAction(() => this.runOutside(context, options));
  }

  private async runOutside(
    context: BriefContext,
    options: { chatId?: string; runKey?: string; candidateIds?: ReadonlySet<string> },
  ): Promise<{ items: number; ran: boolean }> {
    if (options.candidateIds)
      context = {
        ...context,
        mailEventIds: [...options.candidateIds]
          .filter((id) => id.startsWith("mail:"))
          .map((id) => id.slice(5)),
      };
    await this.reconcile(context);
    const at = new Date(this.now());
    const runKey =
      options.runKey ?? JSON.stringify([context.owner, context.localDate, context.slot]);
    const lease = await this.deps.repository.reserve(
      {
        runKey,
        owner: context.owner,
        slot: context.slot,
        localDate: context.localDate,
      },
      at,
    );
    if (!lease) {
      if (!(await this.deps.repository.settled(runKey, context.owner)))
        throw new Error("Proactive run is still in progress; its items remain owed");
      return { items: 0, ran: false };
    }
    const via = context.slot === "now" ? "now" : "brief";
    const limit = context.slot === "now" ? MAX_IMPORTANT_LINES : 6;
    let scope: BriefScope | undefined;
    try {
      if (lease.draft?.length && lease.chatId && lease.messageId) {
        const { draft, chatId, messageId } = lease;
        return await this.inOwnerQueue(context.owner, async () => {
          if (await this.deps.messageExists(chatId, messageId)) {
            await this.deps.repository.stage(lease, draft, chatId, messageId, at);
            if (!(await this.deps.repository.published(lease, via, at)))
              throw new Error("Could not recover sent brief");
            await this.settleSources(context, draft);
            return { items: draft.length, ran: false };
          }
          context = { ...context, now: this.now() };
          if (this.deps.canPublish && !(await this.deps.canPublish(context)))
            throw new Error("Proactive publication paused or quiet");
          const fresh = await this.collect(context);
          const told = await this.deps.repository.toldFor(
            context.owner,
            fresh.map((item) => item.id),
          );
          const eligible = briefCandidates(fresh, context, told, true);
          const keys = new Set(eligible.map(briefFactKey));
          const items = validateDeadlineRisks(
            draft.filter((item) => keys.has(briefFactKey(item))),
            briefCandidates(fresh, context, new Set(), true, true),
            context,
            told,
          );
          const text = renderBrief(items, eligible, limit);
          if (!(await this.deps.repository.stage(lease, items, chatId, messageId, at)))
            throw new Error("Brief lease changed during recovery");
          if (text !== null) {
            const id = await this.deps.deliver(chatId, text, messageId, context);
            if (id !== messageId || !(await this.deps.repository.published(lease, via, at)))
              throw new Error("Could not confirm recovered brief");
          }
          if (items.length) await this.settleSources(context, items);
          return { items: items.length, ran: false };
        });
      }
      const pool = await this.collect(context);
      const told = await this.deps.repository.toldFor(
        context.owner,
        pool.map((item) => item.id),
      );
      const candidates = briefCandidates(pool, context, told, true).filter(
        (item) => !options.candidateIds || options.candidateIds.has(item.id),
      );
      const bounded: BriefCandidate[] = [];
      const grouped = new Map<string, BriefCandidate[]>();
      for (const item of candidates)
        grouped.set(item.source, [...(grouped.get(item.source) ?? []), item]);
      for (const items of grouped.values()) {
        if (context.slot === "now" || items.length <= 20) bounded.push(...items);
        else {
          const sorted = [...items].sort(
            (a, b) => (b.changedAt ?? b.firstObservedAt) - (a.changedAt ?? a.firstObservedAt),
          );
          bounded.push(...sorted.slice(0, 15), ...sorted.slice(-5));
        }
      }
      const chatId = options.chatId ?? (await this.deps.mainChat(context.owner));
      const evidence = briefCandidates(pool, context, new Set(), true, true)
        .filter((item) => ["calendar", "spoken_date", "important_mail"].includes(item.source))
        .sort((a, b) => b.firstObservedAt - a.firstObservedAt)
        .slice(0, 60);
      await this.deps.repository.prune(
        context.owner,
        new Date(context.now - 30 * 86_400_000),
        pool.map((item) => item.id),
      );
      await this.deps.repository.seen(
        lease,
        [...new Map([...bounded, ...evidence].map((item) => [item.id, item])).values()].map(
          ({ id, fingerprint, firstObservedAt }) => ({ id, fingerprint, firstObservedAt }),
        ),
        at,
      );
      const hasGroundedRiskContext = bounded.some(
        (item) =>
          item.source === "put_off" &&
          evidence.some((fact) => fact.firstObservedAt > (item.putOffAt ?? item.firstObservedAt)),
      );
      if (
        !hasGroundedRiskContext &&
        !bounded.some(
          (item) =>
            item.source !== "put_off" ||
            item.newDeadlineRisk ||
            (item.putOffDueAt !== undefined && item.putOffDueAt <= context.now),
        )
      ) {
        await this.deps.repository.stage(lease, [], chatId, "", at);
        return { items: 0, ran: false };
      }
      scope = { lease, context, chatId, candidates: bounded, published: false, itemCount: 0 };
      this.scopes.set(lease.id, scope);
      const ran = await this.deps.turn(
        chatId,
        briefPrompt(bounded, context, context.slot === "now" ? [] : evidence),
        lease.id,
        context,
      );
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

  async reconcile(context: BriefContext): Promise<void> {
    await this.inOwnerQueue(context.owner, () => this.recoverOwner(context));
  }

  private async recoverOwner(context: BriefContext, currentRun?: string): Promise<void> {
    for (;;) {
      const pending = (await this.deps.repository.pending(context.owner)).filter(
        (row) => row.id !== currentRun,
      );
      if (!pending.length) return;
      for (const row of pending) {
        if (!row.draft?.length || !row.chatId || !row.messageId) {
          if (!(await this.deps.repository.cancelDraft(row, new Date(this.now()))))
            throw new Error("Pending publication changed during recovery");
          continue;
        }
        if (await this.deps.messageExists(row.chatId, row.messageId)) {
          const at = new Date(this.now());
          if (
            !(await this.deps.repository.stage(row, row.draft, row.chatId, row.messageId, at)) ||
            !(await this.deps.repository.published(row, row.slot === "now" ? "now" : "brief", at))
          )
            throw new Error("Could not reconcile an owner's sent publication");
          await this.settleSources(
            { ...context, owner: row.ownerKey, slot: row.slot, localDate: row.localDate },
            row.draft,
          );
        } else if (!(await this.deps.repository.cancelDraft(row, new Date(this.now())))) {
          throw new Error("Could not fence an owner's unsent draft");
        }
      }
    }
  }

  private async settleSources(context: BriefContext, items: BriefDraftItem[]): Promise<void> {
    try {
      await this.deps.onPublished?.(context, items);
    } catch (error) {
      log.warn("published brief source cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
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
      await this.recoverOwner(scope.context, scope.lease.id);
      if (scope.published) throw new Error("This brief already published or chose silence");
      if (scope.superseded) throw new Error("Source facts changed; restart this proactive run");
      const limit = scope.context.slot === "now" ? MAX_IMPORTANT_LINES : 6;
      const selected = validateBriefDraft(draft, scope.candidates, limit);
      const context = { ...scope.context, now: this.now() };
      if (this.deps.canPublish && !(await this.deps.canPublish(context)))
        throw new Error("Proactive publication paused or quiet");
      const fresh = await this.collect(context);
      const told = await this.deps.repository.toldFor(
        context.owner,
        fresh.map((item) => item.id),
      );
      const allowed = briefCandidates(fresh, context, told, true);
      if (
        scope.candidates.some((old) =>
          allowed.some(
            (current) => current.id === old.id && current.fingerprint !== old.fingerprint,
          ),
        )
      ) {
        scope.superseded = true;
        throw new Error("Source facts changed; restart this proactive run");
      }
      const keys = new Set(allowed.map(briefFactKey));
      const items = validateDeadlineRisks(
        selected.filter((item) => keys.has(briefFactKey(item))),
        briefCandidates(fresh, context, new Set(), true, true),
        context,
        told,
      );
      const text = renderBrief(items, allowed, limit);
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
        if (
          !(await this.deps.repository.published(
            scope.lease,
            scope.context.slot === "now" ? "now" : "brief",
            new Date(this.now()),
          ))
        )
          throw new Error("Could not confirm brief publication");
      }
      if (items.length) await this.settleSources(context, items);
      scope.published = true;
      scope.itemCount = items.length;
      return { items: items.length, ...(text !== null ? { messageId } : {}) };
    });
  }
}
