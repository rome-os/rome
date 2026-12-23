import type { DashboardIdentity } from "@rome/api-types";
import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { UserRound } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Whose a chat is, as its All chats row shows them. */
export interface ChatOwner {
  /** Their name or email, or null for a viewer who has neither. */
  name: string | null;
  avatarUrl: string | null;
  /** The chat is the viewer's own. */
  own: boolean;
}

/** Another owner comes with the chat. The viewer's own chats name no one, so those take the viewer. */
export function chatOwner(
  chat: ConciergeChatDto,
  viewer: DashboardIdentity | undefined,
): ChatOwner {
  if (chat.owner) {
    return { name: chat.owner, avatarUrl: chat.ownerAvatarUrl ?? null, own: false };
  }
  if (!viewer || viewer.kind === "anonymous") return { name: null, avatarUrl: null, own: true };
  // The name other people's lists show for them, so their tint is the same there.
  const name = viewer.kind === "guardian" ? viewer.displayName || viewer.email : viewer.email;
  return { name: name || null, avatarUrl: viewer.avatarUrl, own: true };
}

const HUES = [25, 70, 115, 160, 205, 250, 295, 340];

/**
 * A hue for each name, picked by the name, so a person keeps theirs. Of two
 * names that pick the same one, the later in the alphabet takes the next free
 * hue. Hues repeat only past eight names.
 */
export function ownerHues(names: Iterable<string>): Map<string, number> {
  const hues = new Map<string, number>();
  for (const name of [...new Set(names)].sort()) {
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
    const taken = new Set(hues.values());
    const from = hash % HUES.length;
    const free = HUES.findIndex((_, i) => !taken.has(HUES[(from + i) % HUES.length]));
    hues.set(name, HUES[(from + Math.max(free, 0)) % HUES.length]);
  }
  return hues;
}

/**
 * The owner's picture at the end of a row, else their initial on their tint.
 * It is centered where the row's menu button is and gives way to it. A touch
 * screen always shows that button, so there it sits before the button.
 */
export function ChatOwnerAvatar({ owner, hue }: { owner: ChatOwner; hue: number | undefined }) {
  const initial = owner.name ? [...owner.name.trim()][0]?.toUpperCase() : undefined;
  return (
    <Avatar
      aria-hidden
      data-chat-owner
      className="pointer-events-none absolute right-[calc(0.25rem+(var(--control-h-sm)-var(--rome-size-20))/2)] size-5 transition-opacity [@media(hover:hover)]:group-hover/topic:opacity-0 [@media(hover:hover)]:group-has-[:focus-visible]/topic:opacity-0 [@media(hover:hover)]:group-has-[[data-state=open]]/topic:opacity-0 [@media(hover:none)]:right-[calc(0.25rem+var(--control-h-sm))]"
      style={hue === undefined ? undefined : ({ "--owner-hue": hue } as CSSProperties)}
    >
      {owner.avatarUrl ? <AvatarImage src={owner.avatarUrl} alt="" /> : null}
      <AvatarFallback
        className="text-aux"
        data-chat-owner-initial={hue === undefined ? "" : "tinted"}
      >
        {initial || <UserRound className="size-3" />}
      </AvatarFallback>
    </Avatar>
  );
}

/**
 * A row's whole name and whose chat it is, beside the row that `children`
 * draws. Without an owner it draws the row alone.
 */
export function ChatOwnerTooltip({
  title,
  owner,
  connection,
  children,
}: {
  title: string;
  owner: ChatOwner | undefined;
  /** The chat is on a connection: its owner keeps it, and did not start it. */
  connection: boolean;
  children: ReactElement;
}) {
  const { t } = useTranslation("common");
  if (!owner) return children;
  const { name, own } = owner;
  const line = own
    ? connection
      ? null
      : t("recentChats.startedByYou")
    : t(connection ? "recentChats.chatOwner" : "recentChats.startedBy", { name });
  return (
    <Tooltip disableHoverableContent>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">
        <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
          <span>{title}</span>
          {line ? <span className="text-background/70">{line}</span> : null}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
