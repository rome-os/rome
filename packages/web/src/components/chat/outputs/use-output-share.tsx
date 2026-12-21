import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { ChatApiError, revokeShare, shareOutput } from "@/lib/chat-api";
import { shareableOrigin } from "@/lib/shareable-origin";
import { type ChatOutput, chatOutputsKey } from "./chat-outputs";

/** What an output's menu does with the file's share link. */
export interface OutputShareActions {
  /** Makes the file's link, after a question, and copies it. */
  share: (output: ChatOutput) => void;
  /** Copies the link the file has, leaving its copy as it is. */
  copyLink: (output: ChatOutput) => void;
  /** Gives the link a copy of the file as it is now, after a question, and copies it. */
  update: (output: ChatOutput) => void;
  /** Revokes the link, after a question. */
  stop: (output: ChatOutput) => void;
}

/**
 * The share link actions of the outputs of chat `chatId`. Render `dialog`
 * once beside the outputs. docs/domains/chats.md#share-link
 */
export function useOutputShare(chatId: string): OutputShareActions & { dialog: ReactNode } {
  const { t } = useTranslation("chat");
  const { confirm, dialog } = useConfirm();
  const { copy } = useCopyFeedback();
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: chatOutputsKey(chatId) });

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

  const post = async (output: ChatOutput, update: boolean) => {
    try {
      const link = await shareOutput(chatId, output.id, update);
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

  const stopSharing = async (output: ChatOutput) => {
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
