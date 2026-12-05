// What a Concierge chat's task links know of their task chats, and when they
// read them again (docs/domains/chats.md#task-link). A chip watches its id
// while it is drawn. A new id is read alone; a change reads only the watched
// ids it names, and one read before that is not drawn now once it is drawn
// again.

import { TASK_LINKS_PAGE, type TaskLinkDto } from "@rome/api-types/task-list";

/** What a task link shows: still reading, a task chat of this chat's owner, or none. */
export type TaskLinkState =
  | { state: "loading" }
  | { state: "found"; task: TaskLinkDto }
  | { state: "none" };

export class TaskLinkReader {
  /** What each id read as: its task chat, or null for none. Kept while the reader lives. */
  private readonly known = new Map<string, TaskLinkDto | null>();
  /** The ids drawn now, with how many chips draw each. */
  private readonly watched = new Map<string, number>();
  /** Ids read before that may have changed while not drawn: read again once drawn. */
  private readonly stale = new Set<string>();
  /** The ids of the read on its way, and those of them a change named meanwhile. */
  private readonly inFlight = new Set<string>();
  private readonly changedInFlight = new Set<string>();
  /** Ids to read once the read on its way ends. */
  private readonly due = new Set<string>();
  private reading = false;
  private flushQueued = false;
  private readonly listeners = new Set<() => void>();
  /** Goes up on every change of `known`, for `useSyncExternalStore`. */
  version = 0;

  constructor(private readonly read: (ids: string[]) => Promise<TaskLinkDto[]>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A chip draws `id`: it is read now unless it was read before. Answers the unwatch. */
  watch(id: string): () => void {
    this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    if (!this.known.has(id) || this.stale.has(id)) this.ask([id]);
    return () => {
      const left = (this.watched.get(id) ?? 1) - 1;
      if (left > 0) this.watched.set(id, left);
      else this.watched.delete(id);
    };
  }

  state(id: string): TaskLinkState {
    if (!this.known.has(id)) return { state: "loading" };
    const task = this.known.get(id);
    return task ? { state: "found", task } : { state: "none" };
  }

  /**
   * The chat's tasks changed: the watched ids among `taskIds` are read
   * again, or every watched one when the server did not say which.
   */
  changed(taskIds?: readonly string[]): void {
    const named = taskIds ? new Set(taskIds) : null;
    for (const id of named ?? [...this.known.keys(), ...this.inFlight]) {
      if (this.known.has(id) || this.inFlight.has(id)) this.stale.add(id);
      // What the read on its way answers may be older than this change.
      if (this.inFlight.has(id)) this.changedInFlight.add(id);
    }
    this.ask([...this.watched.keys()].filter((id) => !named || named.has(id)));
  }

  /** Changes may have been missed: every watched id is read again. */
  reconnected(): void {
    this.changed();
  }

  private ask(ids: readonly string[]): void {
    for (const id of ids) this.due.add(id);
    if (this.due.size === 0 || this.flushQueued) return;
    // The chips of one render watch together, so their ids go in one read.
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      void this.flush();
    });
  }

  /** Reads what is due, one read at a time; what comes due meanwhile follows. */
  private async flush(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      while (this.due.size > 0) {
        const ids = [...this.due].sort();
        this.due.clear();
        for (let start = 0; start < ids.length; start += TASK_LINKS_PAGE) {
          const page = ids.slice(start, start + TASK_LINKS_PAGE);
          for (const id of page) this.inFlight.add(id);
          try {
            const found = new Map((await this.read(page)).map((task) => [task.id, task]));
            for (const id of page) {
              this.known.set(id, found.get(id) ?? null);
              if (!this.changedInFlight.has(id)) this.stale.delete(id);
            }
            this.tell();
          } catch {
            // What the chips show stays, and each is read again once drawn again.
            for (const id of page) this.stale.add(id);
          } finally {
            for (const id of page) {
              this.inFlight.delete(id);
              this.changedInFlight.delete(id);
            }
          }
        }
      }
    } finally {
      this.reading = false;
    }
  }

  private tell(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
