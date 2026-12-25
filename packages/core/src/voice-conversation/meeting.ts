// A voice conversation is a meeting. As it begins, its chat's agent is told
// so once, with how to talk on it, and as it ends the agent is told to work as
// usual again. In between, only the person's words, typed or spoken, reach the
// agent: what else would start a turn in the chat, such as a reminder that
// came due, a task's result or a mail alert, waits here and goes once the call
// is over
// (docs/concepts/rome-cloud.md#voice-conversation). A lost connection leaves
// the meeting open for a moment, so the client that calls again is still in it.

import { type SessionActor, sessionOwnerKey } from "../access/session-actor.js";
import { createLogger } from "../logger.js";

const log = createLogger("voice-meeting");

/** Tells the agent that a meeting begins, and how to talk on it. Said once. */
export const MEETING_START_PROMPT =
  "The user is on a voice call with you and your replies are read aloud, so answer in short, spoken language.";

/** Tells the agent that the meeting ended. */
export const MEETING_END_PROMPT = "The meeting is over, so go back to the way you normally work.";

/**
 * How long a meeting whose connection was lost waits for its client. A client
 * calls again for 30 s, and its last try may take a while to answer.
 */
export const MEETING_RESUME_MS = 45_000;

/**
 * The chats in a meeting now. A turn no person asked for waits on `over`
 * before it goes to its chat. In memory: a restart ends every call too.
 */
export class MeetingChats {
  private readonly open = new Map<string, Set<Promise<void>>>();
  /** The meetings now, by chat and person, for a client that calls again. */
  readonly running = new Map<string, { join(line: MeetingLine): Meeting }>();

  /** Marks `chatId` as in a meeting until the returned function is called. */
  begin(chatId: string): () => void {
    let end = () => {};
    const call = new Promise<void>((resolve) => {
      end = resolve;
    });
    const calls = this.open.get(chatId) ?? new Set();
    this.open.set(chatId, calls.add(call));
    return () => {
      calls.delete(call);
      if (calls.size === 0 && this.open.get(chatId) === calls) this.open.delete(chatId);
      end();
    };
  }

  has(chatId: string): boolean {
    return this.open.has(chatId);
  }

  /** Resolves once `chatId` is in no meeting. */
  async over(chatId: string): Promise<void> {
    for (let calls = this.open.get(chatId); calls; calls = this.open.get(chatId)) {
      await Promise.all(calls);
    }
  }
}

/** What a meeting's own turns need of a system turn. */
export interface MeetingTurnOptions {
  inputLabel: string;
  actor?: SessionActor;
  quiet?: boolean;
  pushLevel?: "active";
  /** The turn is the meeting's own, so it does not wait for its end. */
  inMeeting: true;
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
   * `failed`: it ends so at once. What waited goes after the agent's turn, or
   * at once without one, however the turn went. Does nothing once the person
   * is on another connection.
   */
  leave(how: "ended" | "lost" | "failed"): void;
}

/**
 * Begins the meeting of a call in `chatId` that `actor` is on, or goes on with
 * the one they are in there, whose earlier connection is replaced.
 */
export function beginMeeting(
  deps: {
    chats: MeetingChats;
    runSystemTurn(chatId: string, prompt: string, options: MeetingTurnOptions): Promise<boolean>;
    /** Keeps in the chat that a call of `ms` took place. */
    keep?(chatId: string, ms: number): Promise<unknown>;
    resumeMs?: number;
  },
  chatId: string,
  actor?: SessionActor,
  line: MeetingLine = {},
): Meeting {
  const { running } = deps.chats;
  const key = JSON.stringify([chatId, sessionOwnerKey(actor)]);
  const now = running.get(key);
  if (now) return now.join(line);
  const release = deps.chats.begin(chatId);
  // A call that goes on after Rome itself restarted: its agent knows.
  let told = line.elapsedMs !== undefined;
  let over = false;
  const tell = (prompt: string, options: Omit<MeetingTurnOptions, "inMeeting" | "actor">) =>
    deps
      .runSystemTurn(chatId, prompt, {
        ...options,
        ...(actor ? { actor } : {}),
        inMeeting: true,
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
    if (!ended || !told) return release();
    void tell(MEETING_END_PROMPT, { inputLabel: "Meeting ended", pushLevel: "active" }).finally(
      release,
    );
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
