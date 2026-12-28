// Changes in task chats reach the Concierge as `<task_events>` system turns,
// coalesced per row and delivered to the Concierge chat each row came from
// (task-events.ts), and a Concierge turn that wrote text without speaking gets
// one reminder turn.

import { RESOLVED_BY_EXPIRY, RESOLVED_BY_STOP } from "./approval-expiry.js";
import type { AgentTurnFailure, AgentTurnFinishedEvent } from "@rome-os/app-runtime";
import { openCodeCandidate } from "@rome/api-types/models";
import { CONCIERGE_DONE_DAYS } from "@rome/api-types/concierge";
import type { AgentTurnFailedBeforeStart, EndedAgentTurn, TurnListeners } from "../agent/index.js";
import { visibleInHistory } from "../sessions/turn-links.js";
import { createLogger } from "../logger.js";
import { NUDGE_PROMPT, quotaRecoveryPrompt, shouldNudge } from "./nudge.js";
import {
  CONCIERGE_ACCOUNT,
  type ConciergeService,
  type SystemTurnOptions,
  isConciergeAgent,
  TASK_CHAT_TRIGGER_KIND,
} from "./service.js";
import {
  ANSWER_MAX_CHARS,
  answerPart,
  finalAnswer,
  finalAnswerText,
  taskChatPlace,
} from "./task-chat.js";

export { ANSWER_MAX_CHARS };
import { approvalLine } from "./task-cards.js";
import { type DirtyTask, TaskEventCoalescer, type TaskEventDelivery } from "./task-events.js";
import { ConciergeActivityTracker } from "./activity.js";
import { stopHolds, type TaskStatusView } from "./tasks.js";
import { WaitExpiry } from "./wait-expiry.js";
import { HANDLED_NOTICE } from "./connection-status.js";
import { isConciergeChat } from "../webchat/privacy.js";
import { openQuestion } from "./transcript.js";
import { answerBody, recurringOf } from "./conclusion.js";

import { failoverReason } from "../agent/index.js";

const log = createLogger("concierge-events");

/** A chat on a connection, with the turn that answers there. */
interface ConnectionTurn {
  chat: { id: string; channel: string; threadId: string };
  turnId: string;
}

const DETAIL_EXCERPT_CHARS = 300;
/**
 * The reasoning effort of a turn whose input is only task events, over the
 * Concierge's own low. Medium, not high: the task already did the thinking,
 * and the relay reads its answer and retells it (concierge:baseline measures
 * the relay's cost, latency and quality).
 */
export const TASK_EVENTS_EFFORT = "medium";
const SETTLE_POLL_MS = 200;
const SETTLE_TIMEOUT_MS = 10_000;

function attr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

const excerpt = (text: string, max: number) => {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
};

/** A card's line in a task event: this long whole, a longer one's start and end. */
const REPLY_HEAD_CHARS = 400;
const REPLY_TAIL_CHARS = 300;
/** How far a cut moves to land on a space or line break. */
const CUT_SLACK_CHARS = 30;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A long card line keeps its start and its end, where a closing question sits.
 *  Characters are graphemes, so a cut never splits an emoji. */
function replyExcerpt(text: string): string {
  const chars = Array.from(graphemes.segment(text.trim()), (part) => part.segment);
  if (chars.length <= REPLY_HEAD_CHARS + REPLY_TAIL_CHARS) return chars.join("");
  const space = (from: number, step: number) => {
    for (let i = from, n = 0; n < CUT_SLACK_CHARS; i += step, n++) {
      if (/\s/u.test(chars[i])) return i;
    }
    return -1;
  };
  const headSpace = space(REPLY_HEAD_CHARS - 1, -1);
  const end = headSpace < 0 ? REPLY_HEAD_CHARS : headSpace;
  const tailSpace = space(chars.length - REPLY_TAIL_CHARS, 1);
  const start = tailSpace < 0 ? chars.length - REPLY_TAIL_CHARS : tailSpace + 1;
  const note = `[… ${start - end} characters left out; chat_read shows the full reply]`;
  return `${chars.slice(0, end).join("")}\n${note}\n${chars.slice(start).join("")}`;
}

/** All the answers one task event batch carries, together, at most. */
export const BATCH_ANSWER_MAX_CHARS = 60_000;
/** An answer past the batch's budget still shows this much of its start. */
const ANSWER_MIN_CHARS = 2_000;

/**
 * An answer's lines in a task event: the answer as the guardian would read
 * it, whole, under an `answer:` line, or, past `cap` characters, its start
 * under a line that says how much the Concierge has not seen and where
 * `chat_read` goes on. Returns the characters it shows too.
 */
export function answerLines(
  answer: string,
  cap: number = ANSWER_MAX_CHARS,
): { lines: string[]; shown: number } {
  const part = answerPart(answer, 0, cap);
  if (part.total <= cap) return { lines: ["answer:", answer], shown: part.total };
  return {
    lines: [
      `answer (only its first ${cap} of ${part.total} characters: chat_read with from=${cap} for the rest before you act on it):`,
      part.text,
    ],
    shown: cap,
  };
}

/** The text of a stored user message, for the guardian's words in a task event. */
/** The tool use ids a message sends an answer or a dismissal to. */
function answeredCards(content: string): string[] {
  if (!content.includes("interaction_result")) return [];
  try {
    const parts: unknown = JSON.parse(content);
    if (!Array.isArray(parts)) return [];
    return parts.flatMap((part) => {
      if (!part || typeof part !== "object") return [];
      const { type, toolUseId } = part as { type?: unknown; toolUseId?: unknown };
      return type === "interaction_result" && typeof toolUseId === "string" ? [toolUseId] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Whether the line answers a card: it carries an `interaction_result` that is
 * not a dismissal. A typed reply dismisses the open cards it passes, which
 * still makes it the guardian's own words.
 */
function answersCard(content: string): boolean {
  try {
    const parts: unknown = JSON.parse(content);
    if (!Array.isArray(parts)) return false;
    return parts.some((part) => {
      if (!part || typeof part !== "object") return false;
      const { type, output } = part as { type?: unknown; output?: unknown };
      if (type !== "interaction_result") return false;
      return !(output && typeof output === "object" && "dismissed" in output && output.dismissed);
    });
  } catch {
    return false;
  }
}

/** How an approval in a task chat was decided, as a task event says it. */
function decisionOf(status: string | undefined, resolvedBy: string | null | undefined): string {
  if (resolvedBy === RESOLVED_BY_EXPIRY) return "turned down: nobody answered in time";
  if (resolvedBy === RESOLVED_BY_STOP) return "turned down: the task was stopped";
  if (resolvedBy?.startsWith("rome:")) return "turned down by Rome";
  const who = resolvedBy?.startsWith("visitor:") ? "a teammate" : "the guardian";
  return `${status === "approved" ? "approved" : "rejected"} by ${who}`;
}

/**
 * How a task's work for its messages ends with a turn that ended `status`. The
 * guardian's Stop, or a newer input that supersedes the turn, is no failure.
 */
function reactionEndOf(status: AgentTurnFinishedEvent["status"]): "done" | "failed" | "stopped" {
  if (status === "completed") return "done";
  return status === "interrupted" ? "stopped" : "failed";
}

/** How a task chat's turn ended, as its task's outcome. */
function outcomeOf(status: AgentTurnFinishedEvent["status"]): "succeeded" | "failed" | "stopped" {
  const end = reactionEndOf(status);
  return end === "done" ? "succeeded" : end;
}

function userText(content: string): string {
  try {
    const parts: unknown = JSON.parse(content);
    if (!Array.isArray(parts)) return content;
    return parts
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text"
          ? String((part as { content?: unknown }).content ?? "")
          : "",
      )
      .join(" ");
  } catch {
    return content;
  }
}

// The lifecycle event fires when the agent ends its turn, before the chat's
// stream has written the turn's cards and reply. The stream ends after both.
async function waitForTurnStream(
  service: ConciergeService,
  chatId: string,
  turnId: string,
): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!service.dashboard.chats.activeTurns(chatId).includes(turnId)) return;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

/**
 * The `<task_events>` payloads for these rows, read from the database now, one
 * per Concierge chat the rows came from: one `<task>` per row that still
 * exists, with what changed and the latest words from the chat.
 */
export async function renderTaskEvents(
  service: ConciergeService,
  tasks: DirtyTask[],
): Promise<TaskEventDelivery[]> {
  const { tasks: store, messages, webchatRepo } = service.deps;
  const byChat = new Map<
    string,
    {
      taskIds: string[];
      resultTaskIds: string[];
      blocks: string[];
      owner: string;
      answerChars: number;
    }
  >();
  for (const task of tasks) {
    const found = await store.repo.getWithChat(task.taskId);
    if (!found) continue;
    const { row } = found;
    // As it stands once this report is read: the report itself keeps it active.
    const status = (await store.statusOf([row], { asReported: true })).get(row.id);
    // The chat the row reports to now: its own while live, else its owner's main chat.
    const key = found.conciergeChat.id;
    const group = byChat.get(key) ?? {
      taskIds: [],
      resultTaskIds: [],
      blocks: [],
      owner: found.owner,
      answerChars: 0,
    };
    byChat.set(key, group);
    group.taskIds.push(task.taskId);
    const blocks = group.blocks;
    const changes = task.changes.map((change) => change.kind);
    const lines: string[] = [];
    // A catch-up carries no event of its own, so it says what the chat holds now:
    // without its last words and whether it still runs, the Concierge cannot judge it.
    const caughtUp = changes.includes("catch_up");
    if (row.sessionId && caughtUp) {
      const running = service.dashboard.chats.activeTurns(row.sessionId).length > 0;
      lines.push(`chat: ${running ? "running" : "idle"}`);
    }
    const wantsReply = caughtUp || changes.some((kind) => kind.startsWith("turn_end"));
    if (changes.some((kind) => kind.startsWith("turn_end"))) group.resultTaskIds.push(task.taskId);
    // The answer goes last: every other line is about it, and it may be long.
    const answer: string[] = [];
    if (row.sessionId && wantsReply) {
      const final = await finalAnswer(messages, taskChatPlace(row.sessionId));
      // Every card the answer's turn showed is what `card_forward` sends by
      // id, as it is.
      for (const { id, card } of final?.cards ?? []) {
        lines.push(`card id=${id}: ${replyExcerpt(card.text.replace(/\s+/g, " "))}`);
      }
      // The whole answer, so the Concierge checks it, tells it and answers
      // questions about it from what it holds.
      const text = await finalAnswerText(webchatRepo, row.sessionId, final);
      if (text) {
        const recurring = recurringOf(text);
        if (recurring) lines.push(`recurring: ${recurring}`);
        const body = answerBody(text);
        if (body) {
          // Several long answers in one batch share one budget, so the batch
          // never floods the Concierge's context either.
          const left = BATCH_ANSWER_MAX_CHARS - group.answerChars;
          const told = answerLines(
            body,
            Math.max(ANSWER_MIN_CHARS, Math.min(ANSWER_MAX_CHARS, left)),
          );
          group.answerChars += told.shown;
          answer.push(...told.lines);
        }
      }
    }
    // A scheduled task's owner may want only news or a problem: the Concierge
    // reads it here and judges each run, and its progress, by what it says.
    const progress = changes.some((kind) => kind.startsWith("milestone:"));
    if (row.sessionId && (wantsReply || progress)) {
      const schedule = await service.deps.schedules?.of(task.taskId);
      if (schedule?.report === "when_it_matters") lines.push("report: when_it_matters");
    }
    for (const change of task.changes) {
      if (change.detail) lines.push(change.detail);
    }
    if (changes.includes("chat_deleted")) lines.push("The task chat was deleted.");
    if (changes.includes("stopped_by_owner")) lines.push("The guardian stopped this task.");
    if (changes.includes("done_by_owner")) {
      lines.push("The guardian marked this task done and stopped its work.");
    }
    if (changes.includes("checks_cancelled_by_owner")) {
      lines.push("The guardian cancelled checks of this task. Read chat_list for any left.");
    }
    if (changes.includes("no_response")) {
      lines.push(
        "Nobody answered its question or approval in time, so it ended for no response. Its card shows that and stays answerable. Say nothing now and do not ask again: the next brief lists it once.",
      );
    }
    lines.push(...answer);
    // What the newest turn's result answers, as it stood when that turn
    // ended: a later turn may have taken a follow-up since.
    const replyTo = [...task.changes].reverse().find((change) => change.replyTo)?.replyTo;
    // Only a message the chat it reports to still holds, as for its start message.
    const startMessageId =
      replyTo && (await webchatRepo.getReplyTarget(key, replyTo)) ? replyTo : found.sourceMessageId;
    // What a result came from, so the Concierge knows how far up it can send
    // the task back (docs/domains/agents.md#task-depth).
    const depth =
      row.sessionId && wantsReply
        ? await service.taskDepthOf(row.sessionId).catch(() => null)
        : null;
    const attrs = [
      `chat_id="${attr(row.sessionId)}"`,
      startMessageId ? `start_message_id="${attr(startMessageId)}"` : null,
      `title="${attr(row.title)}"`,
      status ? `status="${status.status}"` : null,
      status?.endReason ? `end_reason="${status.endReason}"` : null,
      depth ? `depth="${depth}"` : null,
      `changes="${attr([...new Set(changes)].join(", "))}"`,
    ]
      .filter(Boolean)
      .join(" ");
    blocks.push(`<task ${attrs}>\n${lines.join("\n")}\n</task>`);
  }
  return [...byChat.entries()].map(([chatId, { taskIds, resultTaskIds, blocks, owner }]) => ({
    chatId,
    owner,
    taskIds,
    resultTaskIds,
    prompt: `<task_events>\n${blocks.join("\n")}\n</task_events>`,
  }));
}

/** Starts listening. Returns the unsubscribe. */
export function startConciergeEvents(
  service: ConciergeService,
  turns: Pick<TurnListeners, "listen">,
  options: {
    delay?: (ms: number) => Promise<void>;
    /**
     * A temporary failure whose retry failed too, or a model limit no other
     * model of the provider could take: the chat shows a card. Absent, it
     * shows only the error.
     */
    unrecovered?: (failed: {
      chatId: string;
      agentName: string;
      sessionId: string;
      turnId: string;
      failure: AgentTurnFailure;
    }) => Promise<void>;
  } = {},
): () => void {
  /** Per chat, the reminder turn that runs, and its end once it fires. */
  const remindersRunning = new Map<string, { finished?: EndedAgentTurn }>();
  /** Per chat on a connection, as channel:thread, the reminder turn that runs, and its id once it ends. */
  const connectionReminders = new Map<string, { finished?: string }>();
  const recoveriesRunning = new Map<string, { finished?: EndedAgentTurn }>();
  const { tasks, webchatRepo, approvals } = service.deps;

  const coalescer = new TaskEventCoalescer({
    now: () => Date.now(),
    render: (dirty) => renderTaskEvents(service, dirty),
    deliver: async ({ chatId: from, owner, prompt, taskIds, resultTaskIds }) => {
      // A row whose chat is gone or archived reports to the main chat.
      const chatId = await service.deliveryChat(from, owner);
      if (!chatId) return "failed";
      // Most reports need no word, so the turn shows no sign that it runs
      // until the Concierge speaks.
      // The tasks whose result this turn checks: a send back to one of
      // them counts against its request's limit.
      const release = service.checkingResults(chatId, resultTaskIds ?? []);
      try {
        return await service.systemTurnOutcome(chatId, prompt, {
          quiet: true,
          pushLevel: "active",
          taskIds,
          // Reading a whole answer and writing what the guardian needs from
          // it takes more thought than a chat line: their own turns stay low.
          reasoningEffort: TASK_EVENTS_EFFORT,
        });
      } finally {
        release();
      }
    },
    carried: (taskId) => service.carriesReport(taskId),
    // A report that ran to its end: its results are said, and the guardian
    // messages they held working settle.
    reported: (taskIds) =>
      void tasks.repo.markReported(taskIds).catch((error: unknown) =>
        log.warn("failed to settle reported results", {
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    giveUp: (taskId) => {
      tasks.markNotSynced(taskId);
      // Its result will not be said: it waits for no report any more, and its
      // messages show that their owner was never told.
      void tasks.repo.markGivenUp(taskId).catch((error: unknown) =>
        log.warn("failed to settle a task's unsaid result", {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  });
  service.attachTaskEvents(coalescer);

  const activity = startActivity(service, coalescer);
  // A stopped or archived task's check never wakes its chat, whatever a
  // crash or a failed cancel left: it is turned down when it fires.
  const releaseFires = service.deps.checks?.guardFires(async (taskId) => {
    const row = await tasks.repo.get(taskId);
    return row !== null && (row.stoppedAt !== null || row.archivedAt !== null);
  });
  // A stopped or archived task keeps no check, whatever a crash left.
  void service.cancelChecksOfEndedTasks().catch((error: unknown) =>
    log.warn("failed to cancel ended tasks' checks", {
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  // A wait nobody answered within the expiry ends its task for no response.
  const stopWaitExpiry = new WaitExpiry({
    tasks,
    expireApprovals: (chatId, turnDown) => service.expireApprovals(chatId, turnDown),
    tell: (taskId) => {
      coalescer.mark({ taskId, kind: "no_response", urgent: false });
      // Its questions still open read expired now; its approvals settle as they are turned down.
      void guard(
        "expired question cards",
        tasks.repo
          .get(taskId)
          .then((row) =>
            row?.sessionId ? service.cardSettled(row.sessionId, "openQuestions") : undefined,
          ),
      );
    },
  }).start();

  // Whether turn `turnId` of chat `chatId` said anything: any message counts
  // as its reply.
  const turnSaid = async (chatId: string, turnId: string) =>
    (await webchatRepo.getTurnChatMessages(chatId, turnId)).some((row) => row.role === "assistant");

  // The messages a completed turn started with and left unanswered: no reply,
  // reaction or task. A 👀 it showed is no answer, as it goes when the turn
  // ends. Read before the turn's end settles them. A message that joined the
  // turn is left out.
  const silentOf = async (chatId: string, ended: string): Promise<string[]> => {
    if (await turnSaid(chatId, ended)) return [];
    const joined = new Set(service.messageStatus.joinedIn(chatId));
    return (await tasks.repo.unansweredOf(chatId, ended)).filter((key) => !joined.has(key));
  };

  // Reacts ✅ to the messages of `keys` still unanswered, so their owner
  // always sees a response (docs/domains/chats.md#reaction). In a chat on a
  // connection the reaction goes to the platform, as the account's.
  const reactToSilent = async (
    chatId: string,
    keys: readonly string[],
    onConnection?: ConnectionTurn,
  ) => {
    for (const key of await tasks.repo.silentAmong(chatId, keys)) {
      const reacted = onConnection
        ? await answerOnConnection(onConnection, key)
        : await webchatRepo.setMessageReaction(chatId, key, "✅");
      if (reacted) await service.messageStatus.reactedTo(chatId, key);
    }
  };

  // Answers message `key` of a chat on a connection with ✅: as the account's
  // reaction where it takes one, and else, or when the platform refuses it,
  // as a short reply, so the message is never left without a sign.
  const answerOnConnection = async ({ chat, turnId }: ConnectionTurn, key: string) => {
    const { reactInChat, sayInChat, takesReaction } = service.deps;
    if (reactInChat && (takesReaction?.(chat.channel) ?? true)) {
      try {
        await reactInChat(chat, key, "✅");
        return true;
      } catch (error) {
        log.warn("✅ refused on its platform; saying it instead", {
          chatId: chat.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!sayInChat) return false;
    // The message is named by the platform's id; a reply quotes it by its key.
    const { replyKeyOf } = service.deps;
    const replyTo = replyKeyOf ? (replyKeyOf(chat.id, key) ?? undefined) : key;
    await sayInChat(chat, { text: HANDLED_NOTICE, ...(replyTo ? { replyTo } : {}), turnId });
    return true;
  };

  // The owner's messages a Concierge turn took settle once the chat runs no
  // turn that carries them: done when it completed, failed when it failed or
  // was abandoned, and stopped, which clears them, when it was stopped. A
  // turn a newer input superseded hands its work on, so its messages stay
  // working until the turn that took it over ends.
  // Answers the messages a completed turn left unanswered, for
  // `reactToSilent` once any recovery of the turn had its chance.
  const settleTurnMarks = async (
    chatId: string,
    ended: string,
    status: AgentTurnFinishedEvent["status"],
    handedOn = false,
    // A chat on a connection settles only the messages the ended turn took:
    // each message there has a turn of its own, queued behind the running
    // one, which no other turn carries on.
    ownOnly = false,
  ): Promise<string[]> => {
    service.messageStatus.turnEnded(chatId, ended);
    // The ended turn's stream may still be draining, so it is left out.
    const running = service.dashboard.chats.activeTurns(chatId).filter((id) => id !== ended);
    // The turn that takes the work over has not started yet when this one
    // ends, so the session says whether a newer input took it over.
    if (status === "interrupted" && (handedOn || (!ownOnly && running.length > 0))) return [];
    const silent =
      status === "completed"
        ? await silentOf(chatId, ended).catch((error: unknown) => {
            log.warn("failed to read the messages a turn left unanswered", {
              chatId,
              error: error instanceof Error ? error.message : String(error),
            });
            return [];
          })
        : [];
    service.turnSettled(chatId);
    // A newer turn already running keeps its own timers and triggers.
    // On a connection the next turn takes its message as it starts, and the
    // ended turn's calls are dropped already: nothing chat-wide is reset.
    if (running.length === 0 && !ownOnly) service.messageStatus.turnSettled(chatId);
    // A turn cut short with nothing carrying it on was stopped by its owner:
    // the messages it took stay stopped, and the next turn is told so.
    const outcome = { stopped: status === "interrupted", failed: status === "error" };
    await (ownOnly
      ? tasks.repo.answerTurn(chatId, ended, new Date(), outcome)
      : tasks.repo.answerTurns(chatId, running, new Date(), outcome)
    ).catch((error: unknown) =>
      log.warn("failed to settle the messages a turn took", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return silent;
  };

  const onConciergeTurn = async (event: EndedAgentTurn, chatId: string) => {
    // Read before any await: the reminder's own finish event fires while the
    // reminder still runs, and the flag clears as soon as it returns.
    const reminder = remindersRunning.get(chatId);
    const reminderRunning = reminder !== undefined;
    if (reminder) reminder.finished = event;
    // A turn a newer input took over hands the guardian messages it took to
    // the turn that takes over, which answers them too.
    if (event.handedOn) {
      void webchatRepo
        .getTurnChatMessages(chatId, event.turn.turnId)
        .then((rows) =>
          service.handOnPrompts(
            chatId,
            rows.filter((row) => row.role === "user").map((row) => row.id),
          ),
        )
        .catch((error: unknown) =>
          log.warn("failed to hand on a turn's messages", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    // The owner's messages a turn took in are done with once it ends, unless
    // a newer input took it over and carries them on: a task panel press
    // reads from this that its turn ended, without paging the chat.
    if (!event.handedOn) {
      // What earlier turns handed on to this one is done with too. Read now,
      // before the turn's end forgets it.
      const carried = [...service.promptsHandedOn(chatId)];
      void webchatRepo
        .getTurnChatMessages(chatId, event.turn.turnId)
        .then((rows) =>
          service.inputsSettled(chatId, [
            ...new Set([
              // Only what the turn took in: one queued behind it waits for its own turn.
              ...rows
                .filter(
                  (row) =>
                    row.role === "user" &&
                    (row.inputState === "consumed" || row.inputState == null),
                )
                .map((row) => row.id),
              ...carried,
            ]),
          ]),
        )
        .catch((error: unknown) =>
          log.warn("failed to tell a turn's messages are done with", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
    }
    // What this turn said settles no news: a report that carries it does,
    // once it runs to its end. Its record of what it said is done with.
    service.forgetTurn(event.turn.turnId);
    // Finish callbacks run before the backend promise settles. Capture them
    // synchronously so a recovery cannot start a second chain or a reminder.
    const active = recoveriesRunning.get(chatId);
    if (active) {
      active.finished = event;
      return;
    }
    const failure = event.status === "error" ? event.output.failure : undefined;
    const reason = failure ? failoverReason(failure, service.deps.accounts.read()) : null;
    // A failed turn that a recovery takes over stays working until it ends.
    const silent = reason
      ? []
      : await settleTurnMarks(chatId, event.turn.turnId, event.status, event.handedOn);
    if (event.status === "error") {
      if (!reason || !failure) return;
      const chain: { finished?: EndedAgentTurn } = {};
      recoveriesRunning.set(chatId, chain);
      try {
        const recover = async (
          input: AgentTurnFailure,
          kind: typeof reason,
          sameThread: boolean,
        ): Promise<AgentTurnFinishedEvent | undefined> => {
          chain.finished = undefined;
          const chat = await webchatRepo.getSession(chatId);
          if (openCodeCandidate(chat?.largeModelSelection)) return event;
          await service.runSystemTurn(
            chatId,
            quotaRecoveryPrompt(input.provider === "openai" ? "Codex" : "Claude", kind, sameThread),
            { ...continuing(event.turn.turnId), recoveringInput: true },
          );
          return chain.finished;
        };
        // A temporary failure gets one retry on the same model after a wait,
        // and a single model's limit another model of the same provider. A
        // quota or a lost login stops here: the chat shows a card, and no
        // other provider takes over.
        let unrecovered: EndedAgentTurn | undefined;
        if (reason === "temporary") {
          await (options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(
            30_000,
          );
          // The wait may have ended the subscription that paid for this turn.
          if (!failoverReason(failure, service.deps.accounts.read())) return;
          const retried = await recover(failure, reason, true);
          if (retried?.status === "error") unrecovered = retried;
        } else if (reason === "model_limit") {
          const moved = await service.switchForModelLimit(chatId, failure);
          if (!moved) unrecovered = event;
          else {
            const retried = await recover(failure, reason, true);
            if (retried?.status === "error") unrecovered = retried;
          }
        }
        const stopped = unrecovered?.status === "error" ? unrecovered.output.failure : undefined;
        if (unrecovered && stopped && options.unrecovered) {
          await options
            .unrecovered({
              chatId,
              agentName: unrecovered.turn.agentName,
              sessionId: unrecovered.turn.sessionId,
              turnId: unrecovered.turn.turnId,
              failure: stopped,
            })
            .catch((error: unknown) =>
              log.warn("provider failure card failed", { chatId, error: String(error) }),
            );
        }
      } finally {
        recoveriesRunning.delete(chatId);
        const left = await settleTurnMarks(
          chatId,
          chain.finished?.turn.turnId ?? event.turn.turnId,
          chain.finished?.status ?? "error",
          chain.finished?.handedOn,
        );
        await answerSilent(chatId, left);
      }
      return;
    }
    const nudge = shouldNudge({
      status: event.status,
      text: event.output.text,
      reminderRunning,
    });
    if (nudge) {
      const running = {} as { finished?: EndedAgentTurn };
      remindersRunning.set(chatId, running);
      try {
        await service.runSystemTurn(chatId, NUDGE_PROMPT, continuing(event.turn.turnId));
      } finally {
        remindersRunning.delete(chatId);
      }
      // The reminder delivers the missed answer: then the turn said something.
      const reminded = running.finished?.turn.turnId;
      if (reminded && (await turnSaid(chatId, reminded).catch(() => true))) return;
    }
    await answerSilent(chatId, silent);
  };

  const answerSilent = async (chatId: string, keys: readonly string[]) => {
    if (keys.length === 0) return;
    await reactToSilent(chatId, keys).catch((error: unknown) =>
      log.warn("failed to react to a message a turn left unanswered", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };

  // Every task chat has a row; a chat that has none (one from before the
  // todo list) is not reported until the Concierge links it.
  const taskOf = async (chatId: string) => {
    const chat = await webchatRepo.getSession(chatId);
    if (chat?.triggerKind !== TASK_CHAT_TRIGGER_KIND) return null;
    return (await tasks.repo.findBySession(chatId))?.id ?? null;
  };

  // When an approval in each chat was last answered, and whether Rome turned
  // it down rather than the guardian answering. The turn that carries on from
  // it is the first to start after.
  const approvalAnswered = new Map<string, { at: number; byRome: boolean }>();
  const onApprovalResolved = (approval: {
    id?: string;
    status?: string;
    description?: string;
    threadId: string | null;
    resolvedBy?: string | null;
  }) => {
    if (!approval.threadId) return;
    const context = { threadId: approval.threadId };
    const byRome = approval.resolvedBy?.startsWith("rome:") === true;
    approvalAnswered.set(context.threadId, { at: Date.now(), byRome });
    const chatId = context.threadId;
    if (approval.id) {
      void guard(
        "decided approval card",
        service.cardSettled(chatId, { kind: "approval", id: approval.id }),
      );
    }
    // The decision is news of its own when the task's turn already ended
    // awaiting it, since no turn may follow, as after a rejection. A turn
    // still running tells its own outcome, and Rome's turn-down on a Stop or
    // an expiry is already the task's stopped or no_response news.
    if (approval.resolvedBy === RESOLVED_BY_STOP || approval.resolvedBy === RESOLVED_BY_EXPIRY) {
      return;
    }
    if (service.dashboard.chats.activeTurns(chatId).length > 0) return;
    void guard(
      "approval decision event",
      taskOf(chatId).then((taskId) => {
        if (!taskId) return;
        const description = excerpt(approval.description ?? "", DETAIL_EXCERPT_CHARS);
        coalescer.mark({
          taskId,
          kind: "approval_decided",
          urgent: false,
          detail: `approval: ${description} — ${decisionOf(approval.status, approval.resolvedBy)}`,
        });
      }),
    );
  };

  const onTaskChatTurn = async (event: AgentTurnFinishedEvent, chatId: string) => {
    const answered = approvalAnswered.get(chatId);
    const carriesApproval =
      answered !== undefined && Date.parse(event.timing.startedAt) >= answered.at;
    if (carriesApproval) approvalAnswered.delete(chatId);
    const turnedDownByRome = carriesApproval && answered.byRome;
    const taskId = await taskOf(chatId);
    if (!taskId) return;
    // The task reads as running until its outcome is written, so its status
    // does not flicker to ended while the turn's stream drains.
    const release = tasks.holdRunning(chatId);
    try {
      await onTaskChatTurnHeld(event, chatId, taskId, carriesApproval, turnedDownByRome);
    } finally {
      release();
      await guard("task status after a turn", tasks.chatChanged(chatId));
    }
  };

  const reopenAfterExpiry = async (taskId: string) => {
    const row = await tasks.repo.get(taskId);
    if (!row?.expiredWaitAt) return;
    // The expired wait goes on while an item it held is still open.
    const since = (await tasks.statusOf([row])).get(taskId)?.waitingSince;
    if (since === row.expiredWaitAt.getTime()) return;
    await tasks.repo.clearWaitExpired(taskId);
  };

  // The turn that set the check a wake-up turn `turnId` of chat `chatId`
  // runs for, as its prompt's defer note names it; null when it names none.
  const wakeOriginOf = async (chatId: string, turnId: string): Promise<string | null> => {
    const trace = await webchatRepo.getTraceContentByTurn(chatId, turnId);
    const events: unknown = trace?.content ? JSON.parse(trace.content) : null;
    if (!Array.isArray(events)) return null;
    const start = events.find(
      (item): item is { type: "turn_start"; userPrompt?: unknown } =>
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "turn_start",
    );
    const prompt = typeof start?.userPrompt === "string" ? start.userPrompt : "";
    return /<defer_note\b[^>]*\bturn_id="([^"]+)"/.exec(prompt)?.[1] ?? null;
  };

  const onTaskChatTurnHeld = async (
    event: AgentTurnFinishedEvent,
    chatId: string,
    taskId: string,
    carriesApproval: boolean,
    turnedDownByRome: boolean,
  ): Promise<void> => {
    await waitForTurnStream(service, chatId, event.turn.turnId);
    const rows = await webchatRepo.getTurnChatMessages(chatId, event.turn.turnId);
    // A completed task may have only an acceptance receipt. A failed
    // start must not report a pending or cancelled prompt to its parent.
    const userRows = rows.filter(
      (row) =>
        row.role === "user" &&
        (visibleInHistory(row.inputState) ||
          (event.status === "completed" && row.inputState === "accepted")),
    );
    // Someone wrote to a task whose wait ended for no response: once that
    // wait is over, it ends as its new work does. Rome's own turn-down of an
    // approval, and the turn that carries on from it, reopen nothing.
    if (!turnedDownByRome && userRows.length > 0) await reopenAfterExpiry(taskId);
    // A follow-up that waited behind an earlier turn is what the result of
    // the turn that took it answers. The message this turn's result answers
    // is read now: a later turn may take a follow-up before the report goes.
    await guard(
      "follow-up start message",
      service.inputsTaken(
        userRows.map((row) => row.id),
        event.turn.turnId,
      ),
    );
    // Who started the turn, as a fact for the Concierge: every turn's end is
    // told, whoever started it. A follow-up the task chat queued sits under
    // the turn that answered it, so the turn is Concierge's when any of its
    // inputs was said as Concierge's account, as a scheduled run's brief is.
    // The guardian answering the task's own card or approval carries on what
    // the Concierge started, so it counts as the Concierge's too. The
    // guardian's typed words are their own turn, and a turn with no input,
    // such as a wake-up the task chat set itself, is the system's.
    // A refused prompt still identifies who tried to start the turn.
    // It is not a wake-up, but its text must never reach the parent.
    const starters = userRows.length
      ? userRows
      : rows.filter((row) => row.role === "user" && row.inputState === "cancelled");
    const started =
      carriesApproval ||
      starters.some((row) => row.senderId === CONCIERGE_ACCOUNT.id || answersCard(row.content));
    const by = started ? "concierge" : starters.length === 0 ? "system" : "guardian";
    // A turn with no input of anyone's is a wake-up: its prompt names the
    // turn that set its check.
    const wakeOf =
      starters.length === 0 && !carriesApproval
        ? await wakeOriginOf(chatId, event.turn.turnId).catch(() => null)
        : null;
    const replyTo =
      (await service
        .replyTargetOf(taskId, event.turn.turnId, { wakeOf, approvalRun: carriesApproval })
        .catch(() => null)) ?? undefined;
    await guard("approval asked", service.noteApprovalAsked(taskId, event.turn.turnId));
    // The guardian's own words reach the chat through the user-input path, which
    // announces nothing, so they are read from the rows of the turn they started.
    const words = userRows.map((row) => userText(row.content)).join(" | ");
    const said =
      by === "guardian" && words ? `guardian: ${excerpt(words, DETAIL_EXCERPT_CHARS)}` : null;
    const question = event.status === "completed" ? openQuestion(rows) : null;
    // How the task chat's work ended, once it has nothing left to run: a turn
    // a newer input took over hands its work on, and ends nothing.
    const stillRunning = service.dashboard.chats
      .activeTurns(chatId)
      .filter((id) => id !== event.turn.turnId);
    if (stillRunning.length === 0 && (event as EndedAgentTurn).handedOn !== true) {
      await tasks.repo
        .setLastOutcome(taskId, outcomeOf(event.status), new Date())
        .catch((error: unknown) =>
          log.warn("failed to write a task's outcome", {
            taskId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      // Its owner's Stop in the task chat stops the task as any Stop does,
      // but a scheduled task's ends only this run (stopFromChat).
      if (outcomeOf(event.status) === "stopped") {
        const row = await tasks.repo.get(taskId);
        if (row && !row.stoppedAt && !row.archivedAt) {
          await service.stopFromChat(taskId).catch((error: unknown) =>
            log.warn("failed to stop a task its chat's Stop ended", {
              taskId,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    }
    if (question) {
      // The question card itself, by the id `card_forward` takes: forwarded,
      // it is the same card in the Concierge chat, answered wherever it is.
      coalescer.mark({
        taskId,
        kind: `turn_end:completed ${question.kind} by=${by}`,
        urgent: true,
        ...(replyTo ? { replyTo } : {}),
        detail: [said, `card id=${question.messageId}: ${question.line}`]
          .filter(Boolean)
          .join("\n"),
      });
      return;
    }
    // The guardian messages the task worked for read the task's status: its
    // outcome, written above, waits for the Concierge's report, so they
    // stay working until the turn that reports it ends. Every turn's end is
    // told, whatever its answer says: the Concierge judges it.
    // A failed turn says why, so the Concierge can tell the guardian.
    const { failure, error } = event.output;
    const cause = event.status === "error" ? (failure?.message ?? error) : undefined;
    const why = cause ? `error: ${excerpt(cause, DETAIL_EXCERPT_CHARS)}` : null;
    const detail = [said, why].filter(Boolean);
    coalescer.mark({
      taskId,
      kind: `turn_end:${event.status} by=${by}`,
      // Every turn's end is told within seconds: the Concierge judges from
      // what it says whether the guardian should hear of it.
      urgent: true,
      ...(replyTo ? { replyTo } : {}),
      ...(detail.length ? { detail: detail.join("\n") } : {}),
    });
  };

  const onApproval = async (approval: {
    id: string;
    status: string;
    description: string;
    payload: unknown;
    threadId: string | null;
  }) => {
    if (approval.status !== "pending" || !approval.threadId) return;
    const context = { threadId: approval.threadId };
    const taskId = await taskOf(context.threadId);
    if (!taskId) return;
    // A stopped task's work can still ask for one as it stops, as an
    // interrupt is accepted before the turn has ended: it is turned down at
    // once, whatever the runtime's interrupt does. A chat in use again, after
    // an unarchive or with only its row archived, keeps its approvals.
    const row = await tasks.repo.get(taskId);
    if (row && stopHolds(row)) {
      await service.turnDownWhileStopped(context.threadId);
      return;
    }
    coalescer.mark({
      taskId,
      kind: "approval",
      urgent: true,
      // The id names the card, so the Concierge can forward it with `card_forward`.
      detail: `card id=${approval.id}: ${excerpt(
        approvalLine(approval.payload, approval.description),
        DETAIL_EXCERPT_CHARS,
      )}`,
    });
  };

  const guard = (label: string, work: Promise<void>) =>
    work.catch((error: unknown) =>
      log.warn(`${label} failed`, {
        error: error instanceof Error ? error.message : String(error),
      }),
    );

  // After a restart, a chat that was active since its row was written may
  // have changes the Concierge never heard of. A task whose result was not
  // said yet lost the report the stopped process held, so it is told again,
  // and its marks settle once that report is said.
  void guard(
    "task catch-up",
    Promise.all([tasks.repo.listBehindTheirChat(), tasks.repo.tasksWithUnsaidOutcome()]).then(
      ([rows, holding]) => {
        for (const taskId of new Set([...rows.map((row) => row.id), ...holding])) {
          coalescer.mark({ taskId, kind: "catch_up", urgent: false });
        }
      },
    ),
  );

  // A Concierge turn in a chat on a connection that never started answers
  // nothing: the messages it took fail, which shows ⚠️ on them there. A
  // message a turn queued behind it took waits for its own turn.
  const onConnectionTurnFailed = async (turn: AgentTurnFailedBeforeStart["turn"]) => {
    const chatId = (await webchatRepo.chatOfSession(turn.sessionId))?.id;
    if (!chatId || !(await service.connectionChat(chatId))) return;
    await service.connectionTurnFailed(chatId, turn.turnId);
  };

  // A turn that failed before it started fires no turn end, so it is told as a failed turn.
  const onFailedBeforeStart = ({ turn, error }: AgentTurnFailedBeforeStart) => {
    const thread = turn.threadContext;
    if (turn.parent || !thread?.threadId) return;
    // A Concierge turn in a chat on a connection settles its messages as
    // failed, as one that failed once started does there.
    if (thread.channel !== "webchat") {
      if (isConciergeAgent(turn.agentName)) {
        void guard(
          `concierge connection turn failure (${turn.turnId})`,
          onConnectionTurnFailed(turn),
        );
      }
      return;
    }
    // A Concierge turn that never started answers nothing: the messages handed
    // on to it settle as a failed turn's, and none is handed on further.
    if (isConciergeAgent(turn.agentName)) {
      // A turn that does run carries them on.
      if (service.dashboard.chats.activeTurns(thread.threadId).some((id) => id !== turn.turnId)) {
        return;
      }
      void guard(
        `concierge turn failure (${turn.turnId})`,
        settleTurnMarks(thread.threadId, turn.turnId, "error").then(() => undefined),
      );
      return;
    }
    const failed: AgentTurnFinishedEvent = {
      type: "agent-turn-finished",
      version: 1,
      turn,
      status: "error",
      timing: { startedAt: "", finishedAt: "", durationMs: 0 },
      output: { text: "", state: "none", error },
      metrics: { toolCallCount: 0, skillWritten: false },
    };
    void guard(`task turn failure (${turn.turnId})`, onTaskChatTurn(failed, thread.threadId));
  };
  service.attachFailedBeforeStart(onFailedBeforeStart);

  // A Concierge turn in a chat on a connection ends as one on the dashboard
  // does: on `done`. A turn whose last text is anything else may have meant
  // it for the chat, which never saw it: one reminder turn asks it to `say`
  // it, as on the dashboard.
  const onConnectionTurn = async (event: EndedAgentTurn) => {
    // What the turn said is out: its repeats need no keeping.
    service.forgetTurn(event.turn.turnId);
    const thread = event.turn.threadContext;
    if (!thread?.threadId) return;
    // Read before any await: the reminder's own end fires while it still runs.
    const place = `${thread.channel}:${thread.threadId}`;
    const reminder = connectionReminders.get(place);
    if (reminder) reminder.finished = event.turn.turnId;
    const chatId = (await webchatRepo.chatOfSession(event.turn.sessionId))?.id;
    const chat = chatId ? await service.connectionChat(chatId) : null;
    if (!chatId || !chat) return;
    // The messages the turn took settle as on the dashboard: done, failed or
    // stopped, which their status on the platform follows.
    const silent = await settleTurnMarks(
      chatId,
      event.turn.turnId,
      event.status,
      event.handedOn,
      true,
    );
    if (
      shouldNudge({
        status: event.status,
        text: event.output.text,
        reminderRunning: reminder !== undefined,
      })
    ) {
      const running: { finished?: string } = {};
      connectionReminders.set(place, running);
      try {
        await service.runSystemTurn(chatId, NUDGE_PROMPT, continuing(event.turn.turnId));
      } finally {
        connectionReminders.delete(place);
      }
      // The reminder delivers the missed answer: then the turn said something.
      if (running.finished && (await turnSaid(chatId, running.finished).catch(() => true))) return;
    }
    if (silent.length > 0) {
      await reactToSilent(chatId, silent, { chat, turnId: event.turn.turnId }).catch(
        (error: unknown) =>
          log.warn("failed to react to a message a turn left unanswered", {
            chatId,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    }
  };

  const unsubscribers = [
    turns.listen({
      couldNotStart: onFailedBeforeStart,
      ended: (event) => {
        const thread = event.turn.threadContext;
        if (
          !event.turn.parent &&
          thread?.channel !== undefined &&
          thread.channel !== "webchat" &&
          isConciergeAgent(event.turn.agentName)
        ) {
          void guard(`concierge connection turn (${event.turn.turnId})`, onConnectionTurn(event));
          return;
        }
        // A subagent's turn belongs to its parent's turn, which reports on its own.
        if (event.turn.parent || thread?.channel !== "webchat" || !thread.threadId) return;
        const chatId = thread.threadId;
        const handled = isConciergeAgent(event.turn.agentName)
          ? onConciergeTurn(event, chatId)
          : onTaskChatTurn(event, chatId);
        void guard(`concierge turn handling (${event.turn.turnId})`, handled);
      },
    }),
    // A task that ended closes the cards it still had open; one that starts
    // again opens them.
    tasks.onEnded((row) => {
      service.forgetMilestone(row.id);
      if (row.sessionId) {
        void guard("task cards closed", service.cardSettled(row.sessionId, "openCards"));
      }
    }),
    approvals.onCreated((approval) => void guard("approval event", onApproval(approval))),
    approvals.onResolved(onApprovalResolved),
    // A decided approval's run settles its card again, with how it went.
    approvals.onChanged((approval, change) => {
      if (change !== "execution" || !approval.threadId) return;
      void guard(
        "approval card execution",
        service.cardSettled(approval.threadId, { kind: "approval", id: approval.id }),
      );
    }),
    // An answer or a dismissal of a card settles it.
    webchatRepo.onMessageInserted((message) => {
      for (const id of answeredCards(message.content)) {
        void guard(
          "answered card",
          service.cardSettled(message.sessionId, { kind: "question", id }),
        );
      }
    }),
  ];

  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    activity();
    stopWaitExpiry();
    releaseFires?.();
    coalescer.stop();
    service.attachTaskEvents(null);
    service.attachFailedBeforeStart(null);
  };
}

/** How many sessions the activity remembers the Concierge chat of before it forgets them all. */
const MOVED_BY_CACHE_LIMIT = 5_000;

/**
 * Starts telling each Concierge chat's activity (activity.ts): its own turn
 * and the tool it is in, cards and approvals, its task chats, and the results
 * the coalescer is about to report. Returns the stop.
 */
function startActivity(service: ConciergeService, coalescer: TaskEventCoalescer): () => void {
  const { tasks, webchatRepo, approvals } = service.deps;
  const running = (chatId: string): boolean => {
    try {
      return service.dashboard.chats.isRunning(chatId);
    } catch {
      return false;
    }
  };

  // Which Concierge chat each session moves. A task chat's row can be written
  // after the chat starts, so a row write forgets its session's answer.
  const movedBy = new Map<string, string[]>();
  const chatOfTask = async (taskId: string): Promise<string | null> =>
    (await tasks.repo.getWithChat(taskId))?.conciergeChat.id ?? null;

  const tracker = new ConciergeActivityTracker({
    now: () => Date.now(),
    isRunning: running,
    isBusy: (chatId) => {
      try {
        return service.dashboard.chats.isBusy(chatId);
      } catch {
        return false;
      }
    },
    openTool: (chatId) => {
      try {
        return service.dashboard.chats.openTool(chatId);
      } catch {
        return null;
      }
    },
    awaitingGuardianSince: (chatIds) => webchatRepo.awaitingGuardianSince(chatIds),
    ownerSpokeAt: (chatId) => webchatRepo.ownerSpokeAt(chatId),
    tasksOf: async (chatId) => {
      const owner = await service.ownerOfChat(chatId);
      if (!owner) return [];
      const since = new Date(Date.now() - CONCIERGE_DONE_DAYS * 24 * 60 * 60 * 1000);
      const found = await tasks.repo.listForConciergeChat(chatId, owner, since);
      const status = await tasks.statusOf(found.map((task) => task.row));
      return found.map((task) => ({
        id: task.row.id,
        title: task.row.title,
        chatId: task.chat.id,
        updatedAt: task.row.updatedAt.getTime(),
        status: status.get(task.row.id)?.status ?? "active",
        waitingSince: status.get(task.row.id)?.waitingSince ?? null,
      }));
    },
    reportPending: () => coalescer.awaitingReport,
    ownerOf: async (chatId) =>
      (await service.conciergeChat(chatId)) ? await service.ownerOfChat(chatId) : null,
    chatsOf: async (owner) => (await service.listChats(owner)).map((chat) => chat.id),
    chatsMovedBy: async (sessionId) => {
      const known = movedBy.get(sessionId);
      if (known) return known;
      const chat = await webchatRepo.getSession(sessionId);
      if (!chat) return [];
      let moved: string[] = [];
      if (isConciergeChat(chat)) {
        moved = [chat.id];
      } else if (chat.triggerKind === TASK_CHAT_TRIGGER_KIND) {
        const row = await tasks.repo.findBySession(sessionId);
        const target = row ? await chatOfTask(row.id) : null;
        if (target) moved = [target];
      }
      if (movedBy.size >= MOVED_BY_CACHE_LIMIT) movedBy.clear();
      movedBy.set(sessionId, moved);
      return moved;
    },
    forgetChatsMovedTo: (chatId) => {
      for (const [sessionId, moved] of movedBy) {
        if (moved.includes(chatId)) movedBy.delete(sessionId);
      }
    },
  });
  service.attachActivity(tracker);

  const guard = (work: Promise<void>) =>
    work.catch((error: unknown) =>
      log.warn("concierge activity update failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  // A task's status reads the same facts: Rome tells its row again when one
  // changes it.
  tasks.attachFacts({
    now: () => Date.now(),
    running: (chatId) => service.dashboard.chats.activeTurns(chatId).length > 0,
    // How long a task has waited is read from its oldest open wait.
    openWaits: (chatIds) => webchatRepo.openWaitsOf(chatIds),
    reportPending: () => coalescer.awaitingReport,
    laterOf: async (taskIds) => (await service.deps.checks?.laterOf(taskIds)) ?? new Map(),
    recurringOf: async (taskIds) =>
      (await service.deps.checks?.recurringOf?.(taskIds)) ?? new Set<string>(),
    checksMadeAt: async (taskIds) => (await service.deps.checks?.madeAtOf?.(taskIds)) ?? new Map(),
  });
  // What a restart lost from memory, such as a running turn, may have ended a task.
  void guard(tasks.keepEndedAll());
  const sessionChanged = (sessionId: string, change: { toolOnly?: boolean } = {}) => {
    void guard(tracker.sessionChanged(sessionId, change));
    if (!change.toolOnly) void guard(tasks.chatChanged(sessionId));
  };
  const approvalChanged = (approval: { threadId: string | null }) => {
    if (approval.threadId) sessionChanged(approval.threadId);
  };

  // The rows about to be reported, so a row that stops being one moves its chat too.
  let reporting = new Set<string>();
  const reportChanged = () => {
    const now = new Set(coalescer.awaitingReport);
    const changed = [...new Set([...reporting, ...now])].filter(
      (taskId) => reporting.has(taskId) !== now.has(taskId),
    );
    reporting = now;
    for (const taskId of changed) {
      void guard(
        chatOfTask(taskId).then((chatId) => (chatId ? tracker.refresh(chatId) : undefined)),
      );
      void guard(tasks.taskChanged(taskId));
    }
  };

  const unsubscribers = [
    service.watchTurns(sessionChanged),
    webchatRepo.onMessageInserted((message) => sessionChanged(message.sessionId)),
    approvals.onCreated(approvalChanged),
    approvals.onResolved(approvalChanged),
    // A write can move the row to another Concierge chat (a new source
    // message): its task chat's answer is read again, and both chats are
    // refreshed.
    tasks.repo.onChange(({ row, conciergeChat }) => {
      if (row.sessionId) movedBy.delete(row.sessionId);
      void guard(tracker.taskChanged(row.id, conciergeChat.id));
      // A task that ended with its result told lets go of its messages.
      void guard(tasks.endLinksIfEnded(row));
    }),
    coalescer.onChange(reportChanged),
    // A task that ended waits on no one: its Concierge chat's "needs you" is read again.
    tasks.onEnded((row) => {
      if (row.sessionId) void guard(tracker.sessionChanged(row.sessionId));
    }),
    // A check scheduled, fired or cancelled moves its task between later and the rest.
    service.deps.checks?.watch((taskId) => {
      void guard(tasks.taskChanged(taskId));
      void guard(
        chatOfTask(taskId).then((chatId) => (chatId ? tracker.refresh(chatId) : undefined)),
      );
    }) ?? (() => {}),
  ];
  return () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    tracker.stop();
    service.attachActivity(null);
    tasks.attachFacts(null);
  };
}

/**
 * The options of a reminder or a recovery of turn `turnId`: it runs at the
 * tier that turn ran at (docs/design/access.md).
 */
function continuing(turnId: string): SystemTurnOptions {
  return { tierSource: { continues: turnId } };
}
