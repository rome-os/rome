// A voice conversation is a meeting. As it begins, its chat's agent is told
// so once, with how to talk on it, and as it ends the agent is told to work as
// usual again (docs/concepts/rome-cloud.md#voice-conversation). A lost
// connection leaves the meeting open for a moment, so the client that calls
// again is still in it.

import { type SessionActor, sessionOwnerKey } from "../access/session-actor.js";
import { createLogger } from "../logger.js";

const log = createLogger("voice-meeting");

/** Tells the agent that a meeting begins, and how to talk on it. Said once. */
export const MEETING_START_PROMPT =
  "The user is on a voice call with you and your replies are read aloud, so answer in short, spoken language.";

/** Tells the agent that the meeting ended. */
export const MEETING_END_PROMPT =
  "The voice call is over, so go back to the way you normally work.";

/**
 * How long a meeting whose connection was lost waits for its client. A client
 * calls again for 30 s, and its last try may take a while to answer.
 */
export const MEETING_RESUME_MS = 45_000;

/** The meetings now, by chat and person, for a client that calls again. */
export type RunningMeetings = Map<string, { live: boolean; join(line: MeetingLine): Meeting }>;

const keyOf = (chatId: string, actor?: SessionActor) =>
  JSON.stringify([chatId, sessionOwnerKey(actor)]);

/** Resume the last connected line, including a fallback to Classic.
 * Native callers can rejoin without sending an elapsed time. */
export function resumeLive(running: RunningMeetings, chatId: string, actor?: SessionActor) {
  return running.get(keyOf(chatId, actor))?.live;
}

/** What a meeting's own turns need of a system turn. */
export interface MeetingTurnOptions {
  inputLabel: string;
  actor?: SessionActor;
  quiet?: boolean;
  pushLevel?: "active";
  shouldRun?: () => boolean;
  onStart?: () => void;
}

/** One connection to a meeting. */
export interface MeetingLine {
  liveContext?: () => string;
  /**
   * How long the call has lasted already, when it goes on after a lost
   * connection. Read only when Rome no longer has the meeting, as after a
   * restart: its agent was told of it before.
   */
  elapsedMs?: number;
  /** The person called again, in the same chat: this connection is over. */
  replaced?: () => void;
}

export interface Meeting {
  /** When the call began, whatever connection it is on now. */
  startedAt: number;
  /**
   * What opens the prompt of the turn about to be sent: the start prompt,
   * while the agent has not had it, as when the person spoke before its own
   * turn could run. Whichever comes first carries it.
   */
  opening(): string | undefined;
  /**
   * The connection is over. `ended`: someone or Rome ended the call, so the
   * chat keeps how long it lasted. `lost`: the meeting stays open for
   * `MEETING_RESUME_MS`, then ends. `failed`: it ends at once. However it
   * ends, the agent is told. Does nothing once the person is on another
   * connection.
   */
  leave(how: "ended" | "lost" | "failed"): void;
}

/**
 * Begins the meeting of a call in `chatId` that `actor` is on, or goes on with
 * the one they are in there, whose earlier connection is replaced.
 */
export function beginMeeting(
  deps: {
    running: RunningMeetings;
    /** Runs a turn in that chat, and in no other when it is gone. */
    runTurn(chatId: string, prompt: string, options: MeetingTurnOptions): Promise<boolean>;
    /** Keeps in the chat that a call of `ms` took place. */
    keep?(chatId: string, ms: number): Promise<unknown>;
    resumeMs?: number;
  },
  chatId: string,
  actor?: SessionActor,
  line: MeetingLine = {},
): Meeting {
  const { running } = deps;
  const key = keyOf(chatId, actor);
  const now = running.get(key);
  if (now) return now.join(line);
  // A call that goes on after Rome itself restarted: its agent knows.
  let told = line.elapsedMs !== undefined || Boolean(line.liveContext);
  const contexts: Array<() => string> = [];
  const startedAt = Date.now() - (line.elapsedMs ?? 0);
  let over = false;
  const tell = (prompt: string, options: Omit<MeetingTurnOptions, "actor">) =>
    deps
      .runTurn(chatId, prompt, {
        ...options,
        ...(actor ? { actor } : {}),
      })
      .catch((err: unknown) => {
        log.warn("meeting prompt not delivered", {
          chatId,
          label: options.inputLabel,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  if (!told) {
    void tell(MEETING_START_PROMPT, {
      inputLabel: "Meeting started",
      quiet: true,
      shouldRun: () => !told && !over,
      onStart: () => {
        told = true;
      },
    });
  }
  let current: MeetingLine | null = null;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    over = true;
    running.delete(key);
    // An agent never told of the meeting has none to end.
    if (!told) return;
    void tell(MEETING_END_PROMPT + contexts.map((context) => context()).join(""), {
      inputLabel: "Meeting ended",
      pushLevel: "active",
    });
  };
  const join = (mine: MeetingLine): Meeting => {
    const entry = running.get(key);
    if (entry) entry.live = Boolean(mine.liveContext);
    if (mine.liveContext) contexts.push(mine.liveContext);
    clearTimeout(waiting);
    const before = current;
    current = mine;
    before?.replaced?.();
    return {
      startedAt,
      opening() {
        if (told) return undefined;
        told = true;
        return MEETING_START_PROMPT;
      },
      leave(how) {
        if (current !== mine) return;
        current = null;
        if (how === "lost") {
          waiting = setTimeout(end, deps.resumeMs ?? MEETING_RESUME_MS);
          waiting.unref?.();
          return;
        }
        if (how === "ended") {
          deps.keep?.(chatId, Date.now() - startedAt).catch((err: unknown) => {
            log.warn("call not kept in its chat", {
              chatId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        end();
      },
    };
  };
  running.set(key, { join, live: false });
  return join(line);
}

/**
 * Ends the meeting `actor` is in in `chatId`, if there is one: they hung up
 * while a new connection was still being made, before it was on the meeting.
 */
export function endMeeting(running: RunningMeetings, chatId: string, actor?: SessionActor): void {
  running.get(keyOf(chatId, actor))?.join({}).leave("ended");
}
