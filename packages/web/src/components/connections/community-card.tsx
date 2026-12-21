import type { ReactNode } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Card } from "@/components/ui/card";
import { useSettingsPrerender } from "@/lib/settings-prerender";

/** The first letter or digit of a name's first two words, as Discord and
 *  Slack mark a community that has no icon: "Rome (Ray's Lab)" is "RR". */
function initials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .map((word) => word.match(/[\p{L}\p{N}]/u)?.[0] ?? "")
    .filter(Boolean);
  return words.slice(0, 2).join("").toUpperCase();
}

/** A community's mark: its icon, or its initials until one loads. */
function CommunityMark({ name, icon }: { name: string; icon: string | null }) {
  const prerendering = useSettingsPrerender();
  return (
    <Avatar className="size-9 rounded-8 after:rounded-8">
      {icon && !prerendering && <AvatarImage src={icon} alt="" className="rounded-8" />}
      <AvatarFallback className="rounded-8 text-aux">{initials(name) || "?"}</AvatarFallback>
    </Avatar>
  );
}

/**
 * One community Rome is in, a Slack workspace or a Discord server, as a card
 * of its own, the way a connected account shows on its page: its mark and
 * name with what can be done to it, then what holds for everyone in it.
 */
export function CommunityCard({
  name,
  icon = null,
  action,
  children,
}: {
  name: string;
  icon?: string | null;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Card className="w-full max-w-md gap-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 grow basis-48 items-center gap-3">
          <CommunityMark name={name} icon={icon} />
          <p className="min-w-0 flex-1 text-ui text-foreground wrap-anywhere">{name}</p>
        </div>
        {action && <div className="ml-auto max-w-full">{action}</div>}
      </div>
      {children}
    </Card>
  );
}
