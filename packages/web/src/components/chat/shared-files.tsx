import { FileX } from "lucide-react";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { fileOfChatLink } from "@rome/api-types/chat-file-links";
import type { SharedChatFile } from "@rome/api-types/shares";
import { cn } from "@/lib/utils";

/** The files a shared chat's link carries, for the messages that link them. */
export interface SharedFiles {
  token: string;
  files: readonly SharedChatFile[];
}

/** Set on a share page alone. Everywhere else a chat's files open as its owner's. */
export const SharedFilesContext = createContext<SharedFiles | null>(null);

/** The page that shows shared file `file` of link `token`. */
function sharedFilePage(token: string, file: SharedChatFile): string {
  return `/share/${encodeURIComponent(token)}/files/${encodeURIComponent(file.id)}`;
}

/**
 * What a share page's visitor gets for `href`: the copy the link carries of the
 * file it names, with that copy's page; null for a file the link carries no copy
 * of, which only the owner can open; undefined for anything that is no file, and
 * outside a share page.
 */
export function useSharedFile(
  href: string | undefined,
): (SharedChatFile & { page: string }) | null | undefined {
  const shared = useContext(SharedFilesContext);
  if (!shared) return undefined;
  const link = fileOfChatLink(href, window.location.host);
  if (link === null) return undefined;
  const file = shared.files.find(({ links }) => links.includes(link));
  return file ? { ...file, page: sharedFilePage(shared.token, file) } : null;
}

/** A file or picture the share link carries no copy of: its name, and that it was not shared. */
export function UnsharedFile({ label, className }: { label: string; className?: string }) {
  const { t } = useTranslation("chat");
  return (
    <span
      data-unshared-file
      className={cn(
        "inline-flex max-w-full items-center gap-2 rounded-8 border border-dashed border-border-strong px-2 py-1 align-middle text-ui text-muted-foreground",
        className,
      )}
    >
      <FileX className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{label}</span>
      <span className="shrink-0 text-aux">{t("share.notShared")}</span>
    </span>
  );
}

/** A link in a message's text to a file the share link carries no copy of. */
export function UnsharedFileLink({ label }: { label: string }) {
  const { t } = useTranslation("chat");
  return (
    <span data-unshared-file className="wrap-anywhere text-muted-foreground">
      <span className="underline decoration-dotted underline-offset-4">{label}</span>{" "}
      <span className="whitespace-nowrap text-aux">({t("share.notShared")})</span>
    </span>
  );
}
