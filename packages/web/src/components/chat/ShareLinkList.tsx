import { formatTimestamp } from "@rome-os/ui/timestamp";
import { Check, Copy, FileText, MessagesSquare, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SHARE_ROW_TILE } from "@/components/chat/ShareFileList";
import { Button } from "@/components/ui/button";
import type { ShareSummary } from "@/lib/chat-api";

/** The live links to a chat and its files, newest first, each to open, copy or revoke. */
export function ShareLinkList({
  id,
  shares,
  copiedUrl,
  onCopy,
  onRevoke,
}: {
  id: string;
  shares: readonly ShareSummary[];
  /** The address copied last, whose button shows a check. */
  copiedUrl: string | null;
  onCopy: (url: string) => void;
  onRevoke: (share: ShareSummary) => void;
}) {
  const { t, i18n } = useTranslation("chat");
  return (
    <ul
      id={id}
      aria-label={t("share.existingHeading", "Active links")}
      className="mt-2 max-h-[min(18rem,40dvh)] divide-y divide-border-subtle overflow-y-auto overscroll-contain rounded-12 border border-border pr-1 pl-3"
    >
      {shares.map((share) => {
        const url = `${window.location.origin}${share.url}`;
        const copyLabel = copiedUrl === url ? t("share.copied", "Copied") : t("share.copy", "Copy");
        const file = share.kind === "file";
        return (
          <li key={share.id} className="flex items-center gap-1 py-2">
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="group flex min-w-0 flex-1 items-center gap-3 rounded-8 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring/50"
              title={t("share.open", "Open in new tab")}
            >
              {/* A chat's links hold its turns or one of its files. */}
              <span
                className={SHARE_ROW_TILE}
                role="img"
                aria-label={file ? t("share.kindFile") : t("share.kindChat")}
              >
                {file ? <FileText className="size-4" /> : <MessagesSquare className="size-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui text-foreground group-hover:underline">
                  {share.title}
                </span>
                <span className="block text-aux text-muted-foreground">
                  {formatTimestamp(share.createdAt, { locale: i18n.language })}
                </span>
              </span>
            </a>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => onCopy(url)}
              aria-label={copyLabel}
              title={copyLabel}
            >
              {copiedUrl === url ? (
                <Check className="size-4 text-primary-text" />
              ) : (
                <Copy className="size-4" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => onRevoke(share)}
              className="text-subtle-foreground hover:text-destructive"
              aria-label={t("share.revoke", "Revoke")}
              title={t("share.revoke", "Revoke")}
            >
              <Trash2 className="size-4" />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
