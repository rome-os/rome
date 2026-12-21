import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { ChatOutputShareLink } from "@rome/api-types/chat-outputs";
import type { OutputShareResult } from "@rome/api-types/shares";
import type { FileAction } from "@/components/file-actions";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import {
  ChatApiError,
  projectFileShareState,
  revokeShare,
  shareOutput,
  shareProjectFile,
} from "@/lib/chat-api";
import { shareableOrigin } from "@/lib/shareable-origin";
import { type ChatOutput, chatOutputsKey } from "./chat-outputs";
import { fileShareActions } from "./OutputActions";

/** A file a menu can share: an output, or a project file. */
export interface ShareableFile {
  name: string;
  shareable?: boolean;
  missing?: boolean;
  share?: ChatOutputShareLink | null;
}

/** What a file's menu does with the file's share link. */
export interface FileShareActions<T extends ShareableFile = ChatOutput> {
  /** Makes the file's link, after a question, and copies it. */
  share: (file: T) => void;
  /** Copies the link the file has, leaving its copy as it is. */
  copyLink: (file: T) => void;
  /** Gives the link a copy of the file as it is now, after a question, and copies it. */
  update: (file: T) => void;
  /** Revokes the link, after a question. */
  stop: (file: T) => void;
}

/** What an output's menu does with the file's share link. */
export type OutputShareActions = FileShareActions<ChatOutput>;

/**
 * The share link actions of the outputs of chat `chatId`. Render `dialog`
 * once beside the outputs. docs/domains/chats.md#share-link
 */
export function useOutputShare(chatId: string): OutputShareActions & { dialog: ReactNode } {
  const queryClient = useQueryClient();
  return useFileShare<ChatOutput>({
    post: (output, update) => shareOutput(chatId, output.id, update),
    refresh: () => void queryClient.invalidateQueries({ queryKey: chatOutputsKey(chatId) }),
  });
}

/**
 * The share link entries of project file `path`'s menu, shared from chat
 * `chatId` (`POST /chat/sessions/:id/files/share`), as an output's are; null
 * ids give none. Render `element` beside the menu. `onOpen` reads the file's
 * link again, so a file saved since offers Update.
 */
export function useProjectFileShare(
  chatId: string | null,
  path: string | null,
): { actions: FileAction[]; element: ReactNode; onOpen: () => void } {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const queryKey = ["project-file-share", chatId, path] as const;
  const enabled = chatId !== null && path?.startsWith("projects/") === true;
  const state = useQuery({
    queryKey,
    queryFn: () => projectFileShareState(chatId ?? "", path ?? ""),
    enabled,
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey });
  const share = useFileShare<ShareableFile & { path: string }>({
    post: (file, update) => shareProjectFile(chatId ?? "", file.path, update),
    // The chat's Outputs tab may list the same file under the same link.
    refresh: () => {
      refresh();
      if (chatId) void queryClient.invalidateQueries({ queryKey: chatOutputsKey(chatId) });
    },
  });
  const actions =
    enabled && path && state.data
      ? fileShareActions(
          {
            path,
            name: path.slice(path.lastIndexOf("/") + 1),
            shareable: state.data.shareable,
            share: state.data.share,
          },
          share,
          t,
        )
      : [];
  return { actions, element: share.dialog, onOpen: refresh };
}

/**
 * The share link actions of a menu's files, which `post` shares and `refresh`
 * reads again after each change. Render `dialog` once beside the menu.
 */
function useFileShare<T extends ShareableFile>({
  post: postFile,
  refresh,
}: {
  post: (file: T, update: boolean) => Promise<OutputShareResult>;
  refresh: () => void;
}): FileShareActions<T> & { dialog: ReactNode } {
  const { t } = useTranslation("chat");
  const { confirm, dialog } = useConfirm();
  const { copy } = useCopyFeedback();

  const copyUrl = async (path: string, done: "copied" | "updated") => {
    // The menu offers no link on a loopback host, whose links open nowhere else.
    const origin = shareableOrigin();
    if (!origin) return;
    const url = `${origin}${path}`;
    if (await copy(url)) {
      toast.success(t(`outputs.share.${done}`), { description: url });
    } else {
      toast.info(t("outputs.share.copyFailed"), { description: url, duration: Infinity });
    }
  };

  const post = async (output: T, update: boolean) => {
    try {
      const link = await postFile(output, update);
      await copyUrl(link.url, update ? "updated" : "copied");
    } catch (error) {
      // The file got a link since the list was read: copy that one as it is.
      const conflict =
        error instanceof ChatApiError && error.status === 409 && !update
          ? (error.payload as { link?: { url?: unknown } } | null)?.link?.url
          : undefined;
      if (typeof conflict === "string") await copyUrl(conflict, "copied");
      else toast.error(t("outputs.share.failed"));
    } finally {
      refresh();
    }
  };

  const stopSharing = async (output: T) => {
    if (!output.share) return;
    try {
      await revokeShare(output.share.id);
      toast.success(t("outputs.share.stopped"));
    } catch {
      toast.error(t("outputs.share.stopFailed"));
    } finally {
      refresh();
    }
  };

  return {
    share: (output) =>
      confirm(
        {
          title: t("outputs.share.title", { name: output.name }),
          description: t("outputs.share.body"),
          confirmLabel: t("outputs.share.create"),
          destructive: false,
        },
        () => void post(output, false),
      ),
    copyLink: (output) => {
      if (output.share) void copyUrl(output.share.url, "copied");
    },
    update: (output) =>
      confirm(
        {
          title: t("outputs.share.updateTitle", { name: output.name }),
          description: t("outputs.share.updateBody"),
          confirmLabel: t("outputs.share.update"),
          destructive: false,
        },
        () => void post(output, true),
      ),
    stop: (output) =>
      confirm(
        {
          title: t("outputs.share.stopTitle", { name: output.name }),
          description: t("outputs.share.stopBody"),
          confirmLabel: t("outputs.share.stop"),
        },
        () => void stopSharing(output),
      ),
    dialog,
  };
}
