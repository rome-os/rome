import { Copy, Download, ExternalLink, Link2, Link2Off, RefreshCw, Share2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { type FileAction, FileActionsMenu, FileContextMenu } from "@/components/file-actions";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { shareableOrigin } from "@/lib/shareable-origin";
import type { ChatOutput } from "./chat-outputs";
import type { FileShareActions, OutputShareActions, ShareableFile } from "./use-output-share";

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

/** One entry of an output's menu, as every file's menu takes it. */
export type OutputAction = FileAction;

/**
 * The share link entries of a file's menu, an output's or a project file's:
 * Share while the file has no link; once it has one, Copy share link, Share
 * latest version while the file differs from the link's copy, and Stop
 * sharing. A file that moved or went keeps Copy share link and Stop sharing.
 * On a loopback host, whose links
 * open on this machine only, only Stop sharing.
 */
export function fileShareActions<T extends ShareableFile>(
  output: T,
  share: FileShareActions<T>,
  t: (key: string) => string,
): FileAction[] {
  const linkable = shareableOrigin() !== null;
  if (!output.share) {
    return linkable && output.shareable && !output.missing
      ? [
          {
            key: "share",
            needsSaved: true,
            label: t("outputs.share.action"),
            icon: <Share2 />,
            onSelect: () => share.share(output),
          },
        ]
      : [];
  }
  const actions: OutputAction[] = linkable
    ? [
        {
          key: "copy-share-link",
          label: t("outputs.share.copyAction"),
          icon: <Link2 />,
          onSelect: () => share.copyLink(output),
        },
      ]
    : [];
  if (linkable && output.share.stale && output.shareable && !output.missing) {
    actions.push({
      key: "update-share-link",
      needsSaved: true,
      label: t("outputs.share.updateAction"),
      icon: <RefreshCw />,
      onSelect: () => share.update(output),
    });
  }
  actions.push({
    key: "stop-sharing",
    label: t("outputs.share.stopAction"),
    icon: <Link2Off />,
    onSelect: () => share.stop(output),
  });
  return actions;
}

/**
 * What the owner can do with an output from its row's menu and its header's:
 * copy its path, download it, share it, and open a page in a tab of its own.
 * An output that moved or went offers only its share link, when it has one.
 * `pageHref` is where a page opens, or null; `share` acts on the file's share
 * link, where the menu offers it.
 */
export function useOutputActions(
  output: ChatOutput,
  pageHref: string | null,
  share?: OutputShareActions,
): OutputAction[] {
  const { t } = useTranslation("chat");
  const { copy } = useCopyFeedback();
  const sharing = share ? fileShareActions(output, share, t) : [];
  if (output.missing) return sharing;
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
  // Download comes second, after Copy path: it is what is most often done.
  if (output.contentUrl) {
    actions.push({
      key: "download",
      label: t("outputs.download"),
      icon: <Download />,
      href: output.contentUrl,
      download: output.name,
    });
  }
  actions.push(...sharing);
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

export { FileActionsMenu as OutputActionsMenu, FileContextMenu as OutputContextMenu };
