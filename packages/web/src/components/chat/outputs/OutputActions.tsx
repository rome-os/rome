import { Copy, Download, Ellipsis, ExternalLink, Link2 } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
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
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import type { ChatOutput } from "./chat-outputs";

/**
 * The path Copy path writes for an output: its `/projects/<project>/<path>` or
 * `/memory/<path>` route, the form the agent's own links take, so an agent
 * reads it back when the owner pastes it into a chat. A shown copy gives the
 * file it copied. Null for a copy of a file outside both folders. The route is
 * the file's path as it is, not encoded for a URL.
 */
export function copyPathOf(output: Pick<ChatOutput, "link" | "links">): string | null {
  return (
    [output.link, ...(output.links ?? [])].find(
      (link): link is string => link !== null && /^\/(projects|memory)\//.test(link),
    ) ?? null
  );
}

/** One entry of an output's menu: something to do, or a link to follow. */
export type OutputAction = {
  key: string;
  label: string;
  icon: ReactNode;
} & ({ onSelect: () => void } | { href: string; download?: string; newTab?: boolean });

/**
 * What the owner can do with an output from its row's menu and its header's:
 * copy its path, copy a share link, download it, and open a page in a tab of
 * its own. Nothing for an output that moved or went. `pageHref` is where a
 * page opens, or null; `onShare` shares the file, where it can be shared.
 */
export function useOutputActions(
  output: ChatOutput,
  pageHref: string | null,
  onShare?: (output: ChatOutput) => void,
): OutputAction[] {
  const { t } = useTranslation("chat");
  const { copy } = useCopyFeedback();
  if (output.missing) return [];
  const actions: OutputAction[] = [];
  const path = copyPathOf(output);
  if (path) {
    actions.push({
      key: "copy-path",
      label: t("outputs.copyPath"),
      icon: <Copy />,
      onSelect: () =>
        void copy(path).then((copied) => {
          if (copied) toast.success(t("outputs.pathCopied"), { description: path });
          else toast.error(t("outputs.copyFailed"));
        }),
    });
  }
  if (onShare && output.shareable) {
    actions.push({
      key: "share",
      label: t(output.shared ? "outputs.share.updateAction" : "outputs.share.action"),
      icon: <Link2 />,
      onSelect: () => onShare(output),
    });
  }
  if (output.contentUrl) {
    actions.push({
      key: "download",
      label: t("outputs.download"),
      icon: <Download />,
      href: output.contentUrl,
      download: output.name,
    });
  }
  if (pageHref) {
    actions.push({
      key: "open-page",
      label: t("outputs.openInNewTab"),
      icon: <ExternalLink />,
      href: pageHref,
      newTab: true,
    });
  }
  return actions;
}

/** The entries of either menu, drawn by its own item. */
function items(actions: OutputAction[], Item: typeof DropdownMenuItem | typeof ContextMenuItem) {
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

/** An output's "…" button and its menu; nothing when there is nothing to do. */
export function OutputActionsMenu({
  actions,
  label,
  className,
}: {
  actions: OutputAction[];
  label: string;
  className?: string;
}) {
  if (actions.length === 0) return null;
  return (
    <DropdownMenu>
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

/** The same menu on a right-click of `children`, an output's row. */
export function OutputContextMenu({
  actions,
  children,
}: {
  actions: OutputAction[];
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
