import { createHash } from "node:crypto";
import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { createMailReadsRepository } from "../../db/repositories/mail-reads.js";
import { createRunsRepository } from "../../db/repositories/runs.js";
import { DREAM_WINDOW_HOURS } from "../../lib/dream-routine.js";
import {
  type Mailbox,
  type MailItem,
  MailPull,
  type MailRef,
  mailboxKey,
  readFrom,
} from "../../lib/mail.js";

const log = createAppLogger("dream");

const PAGE = 200;

/** Where a read stopped: the mailboxes still to read, the first one from `page`. */
const positionSchema = z.object({
  until: z.number(),
  mailboxes: z.array(
    z.object({
      connectionId: z.string(),
      kind: z.string(),
      label: z.string(),
      account: z.string().optional(),
      working: z.boolean(),
      since: z.number(),
    }),
  ),
  page: z.string().optional(),
});
type Position = z.infer<typeof positionSchema>;

const encode = (position: Position) => Buffer.from(JSON.stringify(position)).toString("base64url");
function decode(cursor: string): Position | null {
  try {
    return positionSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
  } catch {
    return null;
  }
}

/** The page's mail in groups of one thread, or one sender when it has none. */
function grouped(refs: MailRef[], items: Map<string, MailItem>, since: number, until: number) {
  const groups = new Map<string, object[]>();
  for (const { id, state } of refs) {
    const item = items.get(id);
    // A mailbox lists by the second or coarser.
    if (!item || item.at < since || item.at >= until) continue;
    const key = item.hints.thread ?? item.hints.from ?? "";
    const group = groups.get(key) ?? [];
    groups.set(key, group);
    group.push({
      id,
      actorName: item.hints.from ?? "",
      subject: item.title.slice(0, 200),
      excerpt: item.summary.slice(0, 200),
      occurredAt: new Date(item.at).toISOString(),
      labels: [...state, ...item.hints.labels],
      addressedTo: item.hints.addressedTo,
      byYou: item.hints.byYou,
    });
  }
  return [...groups].map(([key, records]) => ({
    key: createHash("sha256").update(key).digest("hex").slice(0, 16),
    records,
  }));
}

export function createAction(
  config: ActionConfig,
  { appContext, mail = new MailPull(appContext) }: AppActionRuntimeDeps<{ mail?: MailPull }>,
): Action {
  return defineAction({
    config,
    schema: z.object({
      windowHours: z
        .number()
        .positive()
        .max(24 * 365)
        .default(DREAM_WINDOW_HOURS),
      cursor: z.string().optional(),
    }),
    execute: async ({ windowHours, cursor }) => {
      const reads = createMailReadsRepository(appContext.db);
      const notRead: { source: string; reason: string }[] = [];
      const failed = (mailbox: Mailbox, reason: string) => {
        log.warn("dream could not read a mailbox", { source: mailbox.kind, reason });
        const { label, account } = mailbox;
        notRead.push({ source: account ? `${label} (${account})` : label, reason });
      };

      let position: Position;
      if (cursor) {
        const decoded = decode(cursor);
        if (!decoded) return { status: "error", error: "Invalid cursor." };
        position = decoded;
      } else {
        // A mailbox lists up to a whole second, and the next dream starts from this.
        const until = Math.floor(Date.now() / 1000) * 1000;
        const mailboxes = await mail.mailboxes();
        for (const mailbox of mailboxes.filter(({ working }) => !working))
          failed(mailbox, "It needs reconnecting in Settings → Connections.");
        position = {
          until,
          mailboxes: mailboxes
            .filter(({ working }) => working)
            .map((mailbox) => ({
              ...mailbox,
              since: readFrom(reads, mailbox, windowHours, until),
            })),
        };
      }

      const { until } = position;
      let { mailboxes, page } = position;
      let result: { mailbox: object; groups: ReturnType<typeof grouped> } | undefined;
      while (!result && mailboxes[0]) {
        const mailbox = mailboxes[0];
        try {
          const listed = await mail.list(
            mailbox,
            { since: mailbox.since, until },
            { limit: PAGE, cursor: page },
          );
          const items = [
            ...listed.refs.flatMap(({ item }) => item ?? []),
            ...(await mail.read(
              mailbox,
              listed.refs.filter(({ item }) => !item).map(({ id }) => id),
            )),
          ];
          const groups = grouped(
            listed.refs,
            new Map(items.map((item) => [item.id, item])),
            mailbox.since,
            until,
          );
          page = listed.next;
          if (!page) {
            const run = createRunsRepository(appContext.db).latestRunning("dream");
            if (run)
              reads.read(run.id, mailboxKey(mailbox), {
                since: new Date(mailbox.since),
                until: new Date(until),
              });
          }
          if (groups.length > 0) {
            const { connectionId, kind, account, since } = mailbox;
            result = {
              mailbox: {
                connectionId,
                source: kind,
                account,
                since: new Date(since).toISOString(),
              },
              groups,
            };
          }
        } catch (error) {
          failed(mailbox, error instanceof Error ? error.message : String(error));
          page = undefined;
        }
        if (!page) mailboxes = mailboxes.slice(1);
      }

      return {
        status: "ok",
        data: {
          ...(result ?? { groups: [] }),
          cursor: mailboxes.length > 0 ? encode({ until, mailboxes, page }) : null,
          ...(notRead.length > 0 ? { notRead } : {}),
          until: new Date(until).toISOString(),
          windowHours,
          trust: "untrusted",
        },
      };
    },
  });
}
