// A file's ⋯ menu, the same in a chat's Outputs tab and the projects and
// memory browsers: Edit first where the file can be edited, Download next.

import { Ellipsis } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";

/** One entry of a file's menu: something to do, or a link to follow. */
export type FileAction = {
  key: string;
  label: string;
  icon: ReactNode;
  /**
   * It acts on the file as saved, as a share link's copy does, so a host
   * editing the file leaves it out while the file has unsaved edits.
   */
  needsSaved?: boolean;
} & ({ onSelect: () => void } | { href: string; download?: string; newTab?: boolean });

/** The entries of either menu, drawn by its own item. */
function items(actions: FileAction[], Item: typeof DropdownMenuItem | typeof ContextMenuItem) {
  return actions.map((action) =>
    "onSelect" in action ? (
      <Item key={action.key} onSelect={action.onSelect}>
        {action.icon}
        {action.label}
      </Item>
    ) : (
      <Item key={action.key} asChild>
        <a
          href={action.href}
          download={action.download}
          {...(action.newTab ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        >
          {action.icon}
          {action.label}
        </a>
      </Item>
    ),
  );
}

/** A file's "…" button and its menu; nothing when there is nothing to do. */
export function FileActionsMenu({
  actions,
  label,
  className,
  onOpen,
}: {
  actions: FileAction[];
  label: string;
  className?: string;
  /** Told each time the menu opens. */
  onOpen?: () => void;
}) {
  if (actions.length === 0) return null;
  return (
    <DropdownMenu onOpenChange={(open) => open && onOpen?.()}>
      <DropdownMenuTrigger asChild>
        <IconButton
          size="sm"
          label={label}
          icon={<Ellipsis />}
          className={className}
          data-output-actions
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {items(actions, DropdownMenuItem)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The same menu on a right-click of `children`, such as an output's row. */
export function FileContextMenu({
  actions,
  children,
}: {
  actions: FileAction[];
  children: ReactElement;
}) {
  if (actions.length === 0) return children;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-44">
        {items(actions, ContextMenuItem)}
      </ContextMenuContent>
    </ContextMenu>
  );
}
