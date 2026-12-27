import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { ConciergeChatSettings, WorkingFolder } from "@rome/api-types/concierge";
import { ChatApiError, getChatSettings, updateChatSettings } from "@/lib/chat-api";
import { folderInput, isSettingsConflict } from "../ChatSettingsFields";
import { foldersStored, queueSave } from "../chat-settings-saves";

type FolderEdit = (current: WorkingFolder[]) => WorkingFolder[];

/** How often one folder edit is made again on a list someone else keeps changing. */
const EDIT_TRIES = 3;

/**
 * A Concierge chat's working folders, for the quick bar's entry and its layer.
 * Each edit is stored as it is made. The list is read again as the layer opens
 * and after each turn, as the Concierge can change it in one.
 */
export function useWorkingFolders({
  chatId,
  open,
  turnEnds,
}: {
  chatId: string;
  /** Whether the layer shows, which tells a failed save itself. */
  open: boolean;
  /** Counts the chat's finished turns. */
  turnEnds: number;
}) {
  const { t } = useTranslation("chat");
  // The last answer stays cached, so a chat opened again names its folders at once.
  const queryClient = useQueryClient();
  const [settings, setSettings] = useState<ConciergeChatSettings | null>(
    () => queryClient.getQueryData<ConciergeChatSettings>(["chat-settings", chatId]) ?? null,
  );
  const stored = useRef(settings);
  // Moves with each read, edit and stored answer, so a read that one of them
  // overtook is dropped.
  const version = useRef(0);
  const show = useCallback(
    (answer: ConciergeChatSettings) => {
      version.current++;
      stored.current = answer;
      setSettings(answer);
      queryClient.setQueryData(["chat-settings", chatId], answer);
    },
    [chatId, queryClient],
  );
  // Edits not stored yet. The list shows them made on the stored one, so each
  // is one addition or removal that keeps what someone else changed.
  const [edits, setEdits] = useState<FolderEdit[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const layerShows = useRef(open);

  const read = useCallback(async () => {
    await foldersStored(chatId);
    const at = ++version.current;
    try {
      const answer = await getChatSettings(chatId);
      if (at !== version.current) return;
      show(answer);
      setLoadFailed(false);
    } catch {
      if (at === version.current) setLoadFailed(true);
    }
  }, [chatId, show]);

  // `turnEnds` is why to read again.
  useEffect(() => {
    void read();
  }, [read, turnEnds]);
  useEffect(() => {
    layerShows.current = open;
    if (!open) return;
    setLoadFailed(false);
    setSaveError(null);
    setSaved(false);
    void read();
    return () => {
      layerShows.current = false;
    };
  }, [open, read]);

  /** Stores `edit` made on the stored list, and again on the list as it is when someone changed it. */
  const store = async (edit: FolderEdit) => {
    for (let tries = 1; ; tries++) {
      const before = stored.current?.workingFolders ?? [];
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
    version.current++;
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
      }
    });
  };

  return {
    /** The list with the edits under way, or null until it is first read. */
    folders: settings && edits.reduce((list, edit) => edit(list), settings.workingFolders),
    canEdit: settings?.canEdit !== false,
    saving: edits.length > 0,
    saved,
    error: saveError ?? (loadFailed && open ? t("chatSettings.loadFailed") : null),
    change,
  };
}
