import type { ReactNode } from "react";
import { Ellipsis } from "lucide-react";
import {
  Section,
  SectionActions,
  SectionDescription,
  SectionHeader,
  SectionHeading,
  SectionTitle,
} from "@rome-os/ui/page";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";

/** One community Rome's own app is in, such as a Discord server or a Slack
 *  workspace, as its tile shows it. */
export interface CommunityItem {
  id: string;
  name: string;
  /** Its icon, or null when it has none. */
  icon: string | null;
  /** What ends the name's line, such as a menu. */
  trailing?: ReactNode;
  /** What the tile shows under the name, such as the trust switch. */
  below?: ReactNode;
}

/** The first letters of a name's first two words, as Discord and Slack mark a
 *  community that has no icon. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? "")
    .join("")
    .toUpperCase();
}

/** A community's mark: its icon, or its initials until one loads. */
function Mark({ name, icon }: { name: string; icon: string | null }) {
  return (
    <Avatar className="rounded-8 after:rounded-8">
      {icon && <AvatarImage src={icon} alt="" className="rounded-8" />}
      <AvatarFallback className="rounded-8 text-aux">{initials(name)}</AvatarFallback>
    </Avatar>
  );
}

/** A "…" menu holding one destructive item. */
export function CommunityMenu({
  label,
  item,
  icon,
  disabled,
  onSelect,
}: {
  label: string;
  item: string;
  icon: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label={label} icon={<Ellipsis />} size="sm" disabled={disabled} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem variant="destructive" onSelect={onSelect}>
          {icon}
          {item}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The communities Rome's own app is in, one tile each, under a heading with
 * the action that adds one. The description shows once there is a tile, and
 * `empty` while there is none.
 */
export function CommunityList({
  title,
  description,
  action,
  items,
  empty,
  children,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  /** Null while they load. */
  items: readonly CommunityItem[] | null;
  /** Shown when there is no community, or null to show nothing. */
  empty: string | null;
  /** Shown under the tiles, such as an error. */
  children?: ReactNode;
}) {
  return (
    <Section className="gap-3">
      <SectionHeader className="items-center">
        <SectionHeading>
          <SectionTitle className="text-ui font-medium">{title}</SectionTitle>
          {items !== null && items.length > 0 && (
            <SectionDescription>{description}</SectionDescription>
          )}
        </SectionHeading>
        {action && <SectionActions>{action}</SectionActions>}
      </SectionHeader>
      {items !== null && items.length === 0 && empty !== null ? (
        <div className="rounded-12 border border-dashed border-border-strong px-4 py-8 text-center text-ui text-muted-foreground">
          {empty}
        </div>
      ) : (
        <ul className="grid gap-2">
          {items?.map((item) => (
            <li key={item.id} className="grid">
              <Card className="gap-3 p-3">
                <div className="flex items-center gap-3">
                  <Mark name={item.name || "?"} icon={item.icon} />
                  <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
                    {item.name || item.id}
                  </span>
                  {item.trailing}
                </div>
                {item.below}
              </Card>
            </li>
          ))}
        </ul>
      )}
      {children}
    </Section>
  );
}
