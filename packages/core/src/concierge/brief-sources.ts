import { managedBriefOwners, BRIEF_SETTINGS_KEY } from "./brief-schedules.js";
import type { SaidMessage } from "../chats/message.js";
import type { ConciergeService } from "./service.js";
import { taskChatPlace } from "./task-chat.js";
import { isAppMainChat } from "./main-chat.js";
import { type BriefCandidate, type BriefContext, briefFingerprint, briefFactKey } from "./brief.js";
import type { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import { createLogger } from "../logger.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { ProviderFailurePart } from "@rome/api-types/chat";
import { providerName } from "../webchat/provider-failures.js";

const log = createLogger("concierge-brief");
const DAY = 86_400_000;
export interface BriefSourceDeps {
  service: ConciergeService;
  mail: Pick<
    ConciergeFollowItemsRepository,
    "briefItems" | "expireBriefItems" | "deliveredEvidence"
  >;
  routines: Pick<RoutinesRepository, "findAll">;
  routineRuns: Pick<RoutineRunsRepository, "findByRoutineId">;
  connections(): Promise<
    { id: string | null; state: string | null; kindLabel: string; connectionKind: string }[]
  >;
  calendar(context: BriefContext): Promise<BriefCandidate[]>;
  mailPolicy(
    source: string,
    target: string,
    owner: string,
    kind: string,
    exit: BriefContext["slot"],
  ): Promise<{ allowed: boolean; preference: string | null; nowAllowed?: boolean }>;
  legacyCutoff: number;
  settings: Pick<SettingsRepository, "get" | "set">;
  /** When the owner's last settled morning brief started. Absent, none is known. */
  lastMorningBrief?(owner: string): Promise<Date | null>;
  /** The chats a provider failure stopped, by their unsettled cards. Absent, none is known. */
  stoppedChats?(): Promise<
    {
      chatId: string;
      part: Pick<ProviderFailurePart, "provider" | "reason" | "until" | "continues">;
    }[]
  >;
}

const FAILED = "The task's latest work failed and its outcome has not been reported.";

const STOP_CAUSES: Record<ProviderFailurePart["reason"], string> = {
  quota: "reached its usage limit",
  login: "could not sign in",
  removed: "is no longer connected",
  temporary: "was temporarily unavailable",
  capacity: "was over capacity",
  model_unavailable: "could not run the model the task needs",
  spend_cap: "reached its spending cap",
  credits_used_up: "ran out of Rome credits",
};

/** Why a failed task stopped, when a provider failure stopped it, in the owner's time zone. */
export function stoppedFacts(
  part: Pick<ProviderFailurePart, "provider" | "reason" | "until" | "continues">,
  timeZone: string | undefined,
): string {
  const until = part.until ? Date.parse(part.until) : NaN;
  let ends = "";
  if (Number.isFinite(until)) {
    try {
      ends = `, until ${new Intl.DateTimeFormat("en-US", {
        timeZone,
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(until)}`;
    } catch {
      ends = `, until ${new Date(until).toISOString()}`;
    }
  }
  return `The task stopped because ${providerName(part.provider)} ${STOP_CAUSES[part.reason] ?? "could not run"}${ends}. ${
    part.continues
      ? "Rome continues it by itself once that ends."
      : "It stays stopped until someone continues it from its chat."
  }`;
}

/** Reads this feature's candidates from existing stores, not from a new shared data-source layer. */
export async function collectBriefSources(
  deps: BriefSourceDeps,
  context: BriefContext,
): Promise<BriefCandidate[]> {
  context.sourceReadFailed = false;
  const candidates: BriefCandidate[] = [];
  const add = (
    item: Omit<BriefCandidate, "owner" | "fingerprint" | "firstObservedAt"> & {
      at?: number;
      version?: unknown;
    },
  ) => {
    const { at, version, ...fields } = item;
    candidates.push({
      ...fields,
      owner: context.owner,
      firstObservedAt: at ?? context.now,
      fingerprint: briefFingerprint(
        version ?? { title: item.title, facts: item.facts, url: item.url },
      ),
    });
  };
  const read = async (source: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch {
      context.sourceReadFailed = true;
      log.warn("brief source unavailable", { source });
    }
  };
  await read("mail", async () => {
    if (
      !managedBriefOwners(await deps.settings.get(BRIEF_SETTINGS_KEY)).legacyOwners.has(
        context.owner,
      )
    )
      await deps.mail.expireBriefItems(context.owner, new Date(context.now - 14 * DAY));
    // Each morning brief sees all ordinary mail since the one before it, so a
    // missed or failed run widens the window instead of losing mail.
    const since =
      context.slot === "now"
        ? undefined
        : ((await deps.lastMorningBrief?.(context.owner)) ?? undefined);
    const pending = await deps.mail.briefItems(context.owner, context.mailEventIds, since);
    const evidence =
      context.slot === "now"
        ? []
        : await deps.mail.deliveredEvidence(context.owner, new Date(context.now - 14 * DAY));
    const rows = [...pending, ...evidence];
    const evidenceIds = new Set(evidence.map((row) => row.id));
    for (const row of rows) {
      if (
        row.createdAt.getTime() < context.now - 14 * DAY &&
        !(row.decision === "important" && row.offeredAt === null)
      )
        continue;

      const uncertain =
        row.triageStatus === "unknown"
          ? row.reason === "triage failed" ||
            row.reason === "triage gave no decision" ||
            row.line.startsWith("Not classified:")
          : row.triageStatus !== "ok";
      const policy = await deps.mailPolicy(
        row.source,
        row.target,
        context.owner,
        row.kind,
        context.slot,
      );
      if (
        !evidenceIds.has(row.id) &&
        row.offeredAt &&
        row.createdAt.getTime() < deps.legacyCutoff &&
        policy.nowAllowed !== false
      )
        continue;
      add({
        id: `mail:${row.eventId}`,
        ...(row.recordKey ? { recordKey: row.recordKey } : {}),
        evidenceOnly: evidenceIds.has(row.id),
        source: uncertain
          ? "uncertain_mail"
          : row.decision === "important"
            ? "important_mail"
            : "mail",
        at: row.createdAt.getTime(),
        title: "Open",
        facts: row.line.slice(0, 700),
        url: row.url ?? undefined,
        allowed: policy.allowed,
        preference: policy.preference,
        ...(policy.preference
          ? { version: { line: row.line, preference: policy.preference } }
          : {}),
      });
    }
  });
  if (context.slot === "now") return candidates;
  await read("tasks", async () => {
    const { tasks, webchatRepo } = deps.service.deps;
    const listed = (await tasks.repo.listForAgent(true)).filter(
      (task) => task.owner === context.owner && !task.conciergeChat.onConnection,
    );
    const rows = [];
    for (const task of listed) {
      const chat = await webchatRepo.getSession(task.conciergeChat.id);
      if (chat && isAppMainChat(chat)) continue;
      rows.push(task.row);
    }
    const statuses = await tasks.statusOf(rows);
    const stops = new Map(
      ((await deps.stoppedChats?.().catch(() => [])) ?? []).map((stop) => [stop.chatId, stop.part]),
    );
    for (const row of rows) {
      const status = statuses.get(row.id);
      const url = `#rome-task=${row.id}`;
      const held =
        row.putOffAt != null && (row.putOffWaitSince ?? null) === (status?.waitingSince ?? null);
      if (status?.status === "needs_you") {
        const facts = JSON.stringify({ title: row.title, question: status.openWait });
        add({
          id: `task:${row.id}:wait:${status.waitingSince}`,
          source: held ? "put_off" : "waiting_task",
          title: row.title,
          facts: facts.slice(0, 1000),
          url,
          allowed: true,
          at: held ? row.putOffAt!.getTime() : (status.waitingSince ?? row.createdAt.getTime()),
          ...(held
            ? {
                putOffAt: row.putOffAt!.getTime(),
                version: {
                  title: row.title,
                  facts,
                  url,
                  putOffAt: row.putOffAt!.getTime(),
                  dueAt: row.putOffUntil?.getTime() ?? null,
                },
              }
            : {}),
          ...(held && row.putOffUntil
            ? {
                putOffDueAt: row.putOffUntil.getTime(),
                changedAt:
                  row.putOffUntil.getTime() <= context.now
                    ? row.putOffUntil.getTime()
                    : row.putOffAt!.getTime(),
              }
            : {}),
        });
      }
      if (row.noResponseUnlisted)
        add({
          id: `task:${row.id}:no_response:${row.expiredWaitAt?.getTime() ?? row.updatedAt.getTime()}`,
          source: "ended_task",
          title: row.title,
          facts: "This task ended because its question received no response. It can be resumed.",
          url,
          allowed: true,
          at: row.endedAt?.getTime() ?? context.now,
        });
      if (
        row.lastOutcome === "failed" &&
        (row.reportGivenUp ||
          (row.outcomeUnsaid && row.updatedAt.getTime() <= context.now - 60 * 60_000))
      )
        add({
          id: `task:${row.id}:failed:${row.updatedAt.getTime()}`,
          source: "failed_routine",
          title: row.title,
          facts: stops.has(row.id) ? stoppedFacts(stops.get(row.id)!, context.timeZone) : FAILED,
          // Why it stopped is for the words: a card settling is no new failure to tell.
          version: { title: row.title, facts: FAILED, url },
          url,
          allowed: true,
          at: row.updatedAt.getTime(),
        });
    }
  });
  await read("routines", async () => {
    for (const row of await deps.routines.findAll()) {
      if (
        row.managedBy ||
        row.key?.startsWith("concierge-") ||
        row.actionName === "core:concierge_brief"
      )
        continue;
      const actorOwner = row.createdBy ? sessionOwnerKey(row.createdBy as SessionActor) : null;
      const chatOwner = row.chatId ? await deps.service.ownerOfChat(row.chatId) : null;
      if ((actorOwner ?? chatOwner) !== context.owner) continue;
      if (row.trigger && (row.trigger as { type?: string }).type !== "schedule") continue;
      const [run] = await deps.routineRuns.findByRoutineId(row.id, { limit: 1 });
      if (!run || run.status !== "error" || run.firedAt.getTime() < context.now - 7 * DAY) continue;
      add({
        id: `routine:${row.id}:${run.id}`,
        source: "failed_routine",
        title: row.name,
        facts: "The latest scheduled run failed. Check its run history for details.",
        url: `/routines/${row.id}`,
        allowed: true,
        at: run.firedAt.getTime(),
      });
    }
  });
  if (context.owner === "guardian")
    await read("connections", async () => {
      const key = "conciergeBriefConnectionObservations";
      const previous = (await deps.settings.get(key)) as Record<
        string,
        { broken: boolean; since: number }
      > | null;
      const state: Record<string, { broken: boolean; since: number }> = {};
      for (const view of await deps.connections()) {
        if (!view.id) continue;
        const broken = view.state === "broken";
        const prior = previous?.[view.id];
        const since = broken && prior?.broken ? prior.since : context.now;
        state[view.id] = { broken, since };
        if (!broken) continue;
        add({
          id: `connection:${view.id}:broken`,
          source: "broken_connection",
          title: view.kindLabel,
          facts: `${view.kindLabel} needs its connection repaired.`,
          url: `/settings/connections/${view.connectionKind}`,
          allowed: true,
          at: since,
          version: { connection: view.id, brokenSince: since },
        });
      }
      await deps.settings.set(key, state);
    });
  if (context.owner === "guardian")
    await read("calendar", async () => {
      const key = `conciergeBriefCalendarObservations:${context.owner}`;
      const previous = (await deps.settings.get(key)) as Record<
        string,
        { first: number; last: number }
      > | null;
      const observations = Object.fromEntries(
        Object.entries(previous ?? {}).filter(([, seen]) => seen.last >= context.now - 3 * DAY),
      );
      for (const item of await deps.calendar(context)) {
        const fact = briefFactKey(item);
        const prior = previous?.[fact];
        const first = prior?.first ?? item.firstObservedAt;
        observations[fact] = { first, last: context.now };
        candidates.push({ ...item, firstObservedAt: first });
      }
      await deps.settings.set(key, observations);
    });
  await read("spoken_dates", async () => {
    const main = await deps.service.findChatId(context.owner);
    if (!main) return;
    const places = new Set([main]);
    for (const chat of (await deps.service.deps.webchatRepo.listSessions("all")).slice(0, 30)) {
      if (!chat.appId && (await deps.service.ownerOfLiveChat(chat.id)) === context.owner)
        places.add(chat.id);
      if (places.size >= 10) break;
    }
    for (const chatId of places) {
      const recent: SaidMessage[] = [];
      const cutoff = context.now - 7 * DAY;
      const via = { channel: "webchat" };
      const place = taskChatPlace(chatId);
      let page = await deps.service.deps.messages.recent(place, 30, via);
      for (let pages = 0; pages < 10; pages++) {
        recent.unshift(
          ...page.messages.filter(
            (message) => message.direction === "toRome" && message.at.getTime() >= cutoff,
          ),
        );
        if (
          recent.length >= 30 ||
          !page.older ||
          page.messages.some((message) => message.at.getTime() < cutoff)
        )
          break;
        page = await deps.service.deps.messages.before(place, page.older, 30, via);
      }
      for (const message of recent.slice(-30)) {
        const sender = message.saidBy?.account;
        if (!sender || sender.id !== context.owner) continue;
        add({
          id: `date:${message.id}`,
          source: "spoken_date",
          title: "A date the owner mentioned",
          facts: `Owner-authored message from chat ${chatId}, not a confirmed commitment. Mention a date only if explicitly stated and still applicable: ${message.body.text.slice(0, 1000)}`,
          at: message.at.getTime(),
          allowed: true,
        });
      }
    }
  });
  return candidates;
}
