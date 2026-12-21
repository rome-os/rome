import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { useCopyFeedback } from "@/hooks/use-copy-feedback";
import { ChatApiError, shareOutput } from "@/lib/chat-api";
import { shareableOrigin } from "@/lib/shareable-origin";
import { type ChatOutput, chatOutputsKey } from "./chat-outputs";

/**
 * Copy share link for the outputs of chat `chatId`: asks first, then makes the
 * file's link, or gives the link it has a copy of the file as it is now, and
 * copies the link. Render `dialog` once beside the outputs.
 * docs/domains/chats.md#share-link
 */
export function useOutputShare(chatId: string): {
  share: (output: ChatOutput) => void;
  dialog: ReactNode;
} {
  const { t } = useTranslation("chat");
  const { confirm, dialog } = useConfirm();
  const { copy } = useCopyFeedback();
  const queryClient = useQueryClient();

  const ask = (output: ChatOutput, update: boolean) => {
    const name = output.name;
    confirm(
      {
        title: t(update ? "outputs.share.updateTitle" : "outputs.share.title", { name }),
        description: t(update ? "outputs.share.updateBody" : "outputs.share.body"),
        confirmLabel: t(update ? "outputs.share.update" : "outputs.share.create"),
        destructive: false,
      },
      () => void run(output, update),
    );
  };

  const run = async (output: ChatOutput, update: boolean) => {
    try {
      const link = await shareOutput(chatId, output.id, update);
      const url = `${shareableOrigin() ?? window.location.origin}${link.url}`;
      if (await copy(url)) {
        toast.success(t(update ? "outputs.share.updated" : "outputs.share.copied"), {
          description: url,
        });
      } else {
        toast.info(t("outputs.share.copyFailed"), { description: url, duration: Infinity });
      }
    } catch (error) {
      // The file got a link since the list was read: ask before updating it.
      if (error instanceof ChatApiError && error.status === 409 && !update) ask(output, true);
      else toast.error(t("outputs.share.failed"));
    } finally {
      void queryClient.invalidateQueries({ queryKey: chatOutputsKey(chatId) });
    }
  };

  return { share: (output) => ask(output, output.shared === true), dialog };
}
