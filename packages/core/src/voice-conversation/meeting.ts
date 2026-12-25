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
export const MEETING_END_PROMPT = "The voice call is over, so go back to the way you normally work.";

/**
 * How long a meeting whose connection was lost waits for its client. A client
 * calls again for 30 s, and its last try may take a while to answer.
 */
export const MEETING_RESUME_MS = 45_000;

/** The meetings now, by chat and person, for a client that calls again. */
export type RunningMeetings = Map<string, { join(line: MeetingLine): Meeting }>;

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
  /**
   * How long the call has lasted already, when it goes on after a lost
   * connection: its agent was told of the meeting before.
   */
  elapsedMs?: number;
  /** The person called again, in the same chat: this connection is over. */
  replaced?: () => void;
}

export interface Meeting {
  /**
   * What opens the prompt of the turn about to be sent: the start prompt,
   * while the agent has not had it, as when the person spoke before its own
   * turn could run. Whichever comes first carries it.
   */
  opening(): string | undefined;
  /**
   * The connection is over. `ended`: someone or Rome ended the call, so the
   * chat keeps how long it lasted and the agent is told. `lost`: the meeting
   * stays open for `MEETING_RESUME_MS`, then ends telling the agent nothing.
   * `failed`: it ends so at once. Does nothing once the person is on another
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
    runSystemTurn(chatId: string, prompt: string, options: MeetingTurnOptions): Promise<boolean>;
    /** Keeps in the chat that a call of `ms` took place. */
    keep?(chatId: string, ms: number): Promise<unknown>;
    resumeMs?: number;
  },
  chatId: string,
  actor?: SessionActor,
  line: MeetingLine = {},
): Meeting {
  const { running } = deps;
  const key = JSON.stringify([chatId, sessionOwnerKey(actor)]);
  const now = running.get(key);
  if (now) return now.join(line);
  // A call that goes on after Rome itself restarted: its agent knows.
  let told = line.elapsedMs !== undefined;
  let over = false;
  const tell = (prompt: string, options: Omit<MeetingTurnOptions, "actor">) =>
    deps
      .runSystemTurn(chatId, prompt, {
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
  const end = (ended: boolean) => {
    over = true;
    running.delete(key);
    // An agent never told of the meeting has none to end.
    if (!ended || !told) return;
    void tell(MEETING_END_PROMPT, { inputLabel: "Meeting ended", pushLevel: "active" });
  };
  const join = (mine: MeetingLine): Meeting => {
    clearTimeout(waiting);
    const before = current;
    current = mine;
    before?.replaced?.();
    const startedAt = Date.now() - (mine.elapsedMs ?? 0);
    return {
      opening() {
        if (told) return undefined;
        told = true;
        return MEETING_START_PROMPT;
      },
      leave(how) {
        if (over || current !== mine) return;
        current = null;
        if (how === "lost") {
          waiting = setTimeout(() => end(false), deps.resumeMs ?? MEETING_RESUME_MS);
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
        end(how === "ended");
      },
    };
  };
  running.set(key, { join });
  return join(line);
}
