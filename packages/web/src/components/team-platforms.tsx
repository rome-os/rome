import { Plus } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { FeishuIcon, TelegramIcon, WhatsAppIcon } from "@/components/brand-icons/connection-badges";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { Switch } from "@/components/ui/switch";
import { TextSkeleton } from "@/components/inline-skeleton";

// The panels under each person's line on Settings → Team, one for each
// account they connected on a platform.

/** One person's panels, side by side: each a column of a grid that holds two
 *  on a dialog-wide row and three on a wider one, and one under the other on
 *  a phone. The signed-in person's own panels end with "Connect more
 *  platforms". */
export function PlatformPanels({ mine, children }: { mine: boolean; children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2 @4xl:grid-cols-3">
        {children}
        {mine && <MorePlatforms />}
      </div>
    </div>
  );
}

/**
 * `count` account panels while the platforms load, or nothing for none. With
 * `githubChoice` the first is GitHub's, over the switch of a member who linked none.
 */
export function PlatformPanelsSkeleton({
  mine,
  count,
  githubChoice = false,
}: {
  mine: boolean;
  count: number;
  githubChoice?: boolean;
}) {
  const { t } = useTranslation("settings");
  if (count === 0) return null;
  // A person's own panel holds a button inside its padding and border.
  const panel = (
    <Skeleton className={mine ? "h-[calc(var(--control-h-sm)+1.125rem)] w-full" : "h-11 w-full"} />
  );
  return (
    <PlatformPanels mine={mine}>
      {Array.from({ length: count }, (_, index) =>
        githubChoice && index === 0 ? (
          <div key={index} aria-hidden className="flex min-w-0 flex-col gap-1">
            {panel}
            <div className="flex items-center justify-between gap-3 px-3">
              <span className="text-aux">
                <TextSkeleton>{t("team.github.never")}</TextSkeleton>
              </span>
              <Switch size="sm" disabled checked={false} />
            </div>
          </div>
        ) : (
          <Fragment key={index}>{panel}</Fragment>
        ),
      )}
    </PlatformPanels>
  );
}

/**
 * One person's account on one platform, as a panel under their line: the
 * platform's mark, then the account's avatar and name, or `empty` when they
 * connected none. `open` is the dashed panel that invites the person to
 * connect, and `warning` carries a `note` under the name.
 */
export function AccountPanel({
  icon,
  platform,
  shown,
  empty,
  tone,
  actions,
  note,
}: {
  icon: ReactNode;
  /** The platform's name, for a screen reader. */
  platform: string;
  shown: { name: string; avatarUrl: string | null } | null;
  empty: string;
  tone: "filled" | "open" | "warning";
  actions?: ReactNode;
  note?: string | undefined;
}) {
  return (
    <div
      className={cn(
        "flex min-h-11 w-full flex-col justify-center gap-1 rounded-8 px-3 py-2",
        tone === "warning"
          ? "bg-warning-bg"
          : tone === "open"
            ? "border border-dashed border-border-strong"
            : "bg-surface-muted",
      )}
    >
      <div className="flex items-center gap-3">
        {icon}
        <span className="sr-only">{platform}</span>
        {shown?.avatarUrl && (
          <img src={shown.avatarUrl} alt="" className="size-6 shrink-0 rounded-full" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-ui",
            shown ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {shown ? shown.name : empty}
        </span>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {note && <span className="text-aux text-warning-fg">{note}</span>}
    </div>
  );
}

/** The platforms a person will connect here next. */
const MORE_PLATFORMS = [
  { name: "Feishu", Icon: FeishuIcon },
  { name: "Telegram", Icon: TelegramIcon },
  { name: "WhatsApp", Icon: WhatsAppIcon },
] as const;

/** "Connect more platforms": a card the size of an account panel, beside the
 *  others on a wide screen and under them on a phone, that answers it is
 *  coming soon. */
function MorePlatforms() {
  const { t } = useTranslation("settings");
  return (
    <button
      type="button"
      onClick={() => toast(t("team.discord.comingSoonAll"))}
      className="flex min-h-11 w-full items-center gap-3 rounded-8 border border-dashed border-border-strong px-3 py-2 text-left text-muted-foreground transition-colors hover:bg-surface-muted hover:text-foreground"
    >
      <Plus className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-ui">{t("team.discord.morePlatforms")}</span>
      <span className="flex shrink-0 items-center gap-1" aria-hidden>
        {MORE_PLATFORMS.map(({ name, Icon }) => (
          <Icon key={name} className="size-4 opacity-70" />
        ))}
      </span>
    </button>
  );
}
