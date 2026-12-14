import { z } from "zod";

/** The dashboard stops counting a chat's unread messages here, and the count reads 99+. */
const UNREAD_CAP = 100;

/**
 * A Concierge chat as the open Rome's dashboard reports it to the tray: `name`
 * is the label its chat list shows, in the dashboard's language, and `unread`
 * the count it shows (docs/domains/chats.md#tray).
 */
const trayChatSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(500),
  main: z.boolean(),
  unread: z.number().int().min(0),
  pinnedAt: z.string().nullable(),
  activityAt: z.string().nullable(),
});

export const trayChatsSchema = z.array(trayChatSchema).max(1000);

export type TrayChat = z.infer<typeof trayChatSchema>;

const time = (value: string | null): number => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * The tray's two groups of chats. The first holds the main chat, then the
 * pinned topic chats, the latest pinned first. The second holds the other
 * topic chats with unread messages, the latest active first. A read chat that
 * is not pinned is in neither.
 */
export function trayChatGroups(chats: readonly TrayChat[]): [TrayChat[], TrayChat[]] {
  const topics = chats.filter((chat) => !chat.main);
  const pinned = topics
    .filter((chat) => chat.pinnedAt !== null)
    .sort((a, b) => time(b.pinnedAt) - time(a.pinnedAt));
  const unread = topics
    .filter((chat) => chat.pinnedAt === null && chat.unread > 0)
    .sort((a, b) => time(b.activityAt) - time(a.activityAt));
  return [[...chats.filter((chat) => chat.main), ...pinned], unread];
}

/** A count as the tray prints it: null for none, and 99+ from the cap up. */
export function unreadLabel(count: number): string | null {
  if (count <= 0) return null;
  return count >= UNREAD_CAP ? "99+" : String(count);
}

/**
 * The count beside the tray icon and on the Dock icon: the person's unread messages
 * on the open Rome, as that Rome counted them (docs/domains/chats.md#app-icon-badge).
 */
export const trayCountSchema = z.number().int().min(0);
