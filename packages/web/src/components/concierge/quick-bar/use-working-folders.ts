import { useEffect, useRef, useState } from "react";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ConciergeChatSettings, WorkingFolder } from "@rome/api-types/concierge";
import { ChatApiError, getChatSettings, updateChatSettings } from "@/lib/chat-api";
import { folderInput, isSettingsConflict } from "../ChatSettingsFields";
import { foldersStored, queueSave } from "../chat-settings-saves";

type FolderEdit = (current: WorkingFolder[]) => WorkingFolder[];

/** How often one folder edit is made again on a list someone else keeps changing. */
const EDIT_TRIES = 3;

const chatSettingsKey = (chatId: string) => ["chat-settings", chatId] as const;

/**
 * Reads a Concierge chat's settings again, once a turn or a teammate may have
 * changed them. A read under way may have started before the change, so it is
 * dropped: a first read would otherwise be reused.
 */
export function refreshChatSettings(queryClient: QueryClient, chatId: string): void {
  const queryKey = chatSettingsKey(chatId);
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

/** A Concierge chat's settings, as last read. Mounting it reads them again behind what it shows. */
export function useChatSettings(chatId: string) {
  return useQuery({
    queryKey: chatSettingsKey(chatId),
    // Read once no edit is left running, so the answer holds them all.
    queryFn: async () => {
      await foldersStored(chatId);
      return getChatSettings(chatId);
    },
    // Settings kept from an earlier visit may have missed a change made since.
    refetchOnMount: "always",
  });
}

/** Puts a chat's memory in its settings as read. A read under way may hold the memory from before. */
export async function showChatMemory(
  queryClient: QueryClient,
  chatId: string,
  memory: ConciergeChatSettings["memory"],
): Promise<void> {
  const queryKey = chatSettingsKey(chatId);
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData<ConciergeChatSettings>(
    queryKey,
    (settings) => settings && { ...settings, memory },
  );
  void queryClient.invalidateQueries({ queryKey });
}

/**
 * A Concierge chat's working folders, for the quick bar's entry and its layer.
 * Each edit is stored as it is made. The list is read again as the layer opens.
 */
export function useWorkingFolders({
  chatId,
  open,
}: {
  chatId: string;
  /** Whether the layer shows, which tells a failed save itself. */
  open: boolean;
}) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const queryKey = chatSettingsKey(chatId);
  const { data: settings, isError, refetch } = useChatSettings(chatId);
  // Only the folders are taken: the answer's memory may be from before a save made meanwhile.
  const show = (answer: ConciergeChatSettings) =>
    queryClient.setQueryData<ConciergeChatSettings>(queryKey, (current) =>
      current ? { ...current, workingFolders: answer.workingFolders } : answer,
    );
  // Edits not stored yet. The list shows them made on the stored one, so each
  // is one addition or removal that keeps what someone else changed.
  const [edits, setEdits] = useState<FolderEdit[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const layerShows = useRef(open);

  useEffect(() => {
    layerShows.current = open;
    if (!open) return;
    setSaveError(null);
    setSaved(false);
    void refetch();
    return () => {
      layerShows.current = false;
    };
  }, [open, refetch]);

  /** Stores `edit` made on the stored list, and again on the list as it is when someone changed it. */
  const store = async (edit: FolderEdit) => {
    for (let tries = 1; ; tries++) {
      const before =
        queryClient.getQueryData<ConciergeChatSettings>(queryKey)?.workingFolders ?? [];
      const next = edit(before);
      // Someone else made the same change.
      if (next.length === before.length) return;
      try {
        show(
          await updateChatSettings(chatId, {
            workingFolders: next.map(folderInput),
            expectedWorkingFolders: before.map(folderInput),
          }),
        );
        return;
      } catch (failure) {
        const conflict =
          failure instanceof ChatApiError && failure.status === 409 && isSettingsConflict(failure);
        if (!conflict || tries === EDIT_TRIES) throw failure;
        show(await getChatSettings(chatId));
      }
    }
  };
  const change = (edit: FolderEdit) => {
    // A read on its way would put back the list from before this edit.
    void queryClient.cancelQueries({ queryKey });
    setSaveError(null);
    setEdits((current) => [...current, edit]);
    queueSave(chatId, "folders", async () => {
      try {
        await store(edit);
        setSaved(true);
        return true;
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : String(failure);
        setSaved(false);
        // The layer, or the chat, may be gone by the time the server answers.
        if (layerShows.current) setSaveError(message);
        else toast.error(message);
        return false;
      } finally {
        setEdits((current) => current.filter((other) => other !== edit));
        refreshChatSettings(queryClient, chatId);
      }
    });
  };

  return {
    /** The list with the edits under way, or null until it is first read. */
    folders: settings ? edits.reduce((list, edit) => edit(list), settings.workingFolders) : null,
    canEdit: settings?.canEdit !== false,
    saving: edits.length > 0,
    saved,
    error: saveError ?? (isError && open ? t("chatSettings.loadFailed") : null),
    change,
  };
}
