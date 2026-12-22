// How much of a mailbox's Gmail limit Rome used in the last minute. Main makes
// every Gmail call, so it sees all of them. Another Rome on the same mailbox
// shares the limit and is not seen here.

const WINDOW_MS = 60_000;
/** Of the 6,000 units Gmail gives a user each minute, what is used before
 *  background reads hold off. The rest is for new mail and people.
 *  https://developers.google.com/workspace/gmail/api/reference/quota */
export const BACKGROUND_UNITS = 4_000;

/** What reading one message costs: its headers, or its full content. */
export const MESSAGE_UNITS = 20;
export const FULL_MESSAGE_UNITS = 60;

const COSTS: readonly [RegExp, light: number, full?: number][] = [
  [/\/messages\/send(?:\?|$)|\/watch$/, 100],
  [/\/messages$/, 5],
  [/\/messages\/[^/]+\/attachments\//, 20],
  [/\/messages\//, MESSAGE_UNITS, FULL_MESSAGE_UNITS],
  [/\/threads$/, 10],
  [/\/threads\//, 40, 120],
  [/\/history$/, 2],
  [/\/profile$/, 1],
];

/** The units a call costs. Gmail reads a message in full unless told not to. */
export function gmailUnits(path: string, format?: unknown): number {
  const [, light, full] = COSTS.find(([pattern]) => pattern.test(path)) ?? [, 100];
  return format === "metadata" || format === "minimal" ? light : (full ?? light);
}

export class GmailUsage {
  private calls: { at: number; units: number }[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  add(units: number): void {
    this.calls = this.recent();
    this.calls.push({ at: this.now(), units });
  }

  /** How long until `units` more stay within what background reads may use. */
  waitMs(units: number): number {
    const calls = this.recent();
    // A read larger than the whole allowance waits for an empty minute.
    const room = BACKGROUND_UNITS - Math.min(units, BACKGROUND_UNITS);
    let used = calls.reduce((sum, call) => sum + call.units, 0);
    let wait = 0;
    for (const call of calls) {
      if (used <= room) break;
      used -= call.units;
      wait = call.at + WINDOW_MS - this.now();
    }
    return wait;
  }

  private recent() {
    const from = this.now() - WINDOW_MS;
    return this.calls.filter((call) => call.at > from);
  }
}

const mailboxes = new Map<string, GmailUsage>();

/** The usage of the mailbox a connection reaches. It outlives the connection's
 *  Actor, which every credential renewal replaces. */
export function gmailUsageOf(connectionId: string): GmailUsage {
  let usage = mailboxes.get(connectionId);
  if (!usage) mailboxes.set(connectionId, (usage = new GmailUsage()));
  return usage;
}
