import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import type {
  ConciergeChatSettingsUpdate,
  WorkingFolder,
  WorkingFolderInput,
} from "@rome/api-types/concierge";
import { getConciergeChatSettings, updateConciergeChatSettings } from "@/lib/chat-api";

/**
 * A Concierge chat's working folders, as the composer shows and changes them
 * (docs/domains/chats.md#working-folder). A new topic chat's draft holds them
 * until its first message starts the chat; an open chat saves each change.
 */
export interface ChatFoldersControl {
  folders: WorkingFolder[];
  add: (folder: WorkingFolder) => void;
  remove: (folder: WorkingFolder) => void;
  /** While the first send starts the chat with these folders, they cannot change. */
  disabled?: boolean;
}

/** A working folder as the server takes it. */
export function folderInput(folder: WorkingFolder): WorkingFolderInput {
  return folder.kind === "project"
    ? { kind: "project", path: folder.path }
    : { kind: "device", deviceId: folder.deviceId, path: folder.path };
}

/** One key per place: a project by its path, a device folder by its device and path. */
export function folderKey(folder: WorkingFolder): string {
  return folder.kind === "project" ? `p:${folder.path}` : `d:${folder.deviceId}:${folder.path}`;
}

/**
 * The working folders of open Concierge chat `chatId`, or undefined without
 * one. Each change is saved as an addition or a removal, so a folder the
 * Concierge added meanwhile stays. The list is read again when a turn ends,
 * as the Concierge may have changed it.
 */
export function useChatFolders(
  chatId: string | null,
  streaming: boolean,
): ChatFoldersControl | undefined {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["concierge-chat-settings", chatId] as const, [chatId]);
  const query = useQuery({
    queryKey,
    queryFn: () => getConciergeChatSettings(chatId ?? ""),
    enabled: chatId !== null,
  });
  const refetch = query.refetch;
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    if (wasStreaming.current && !streaming) void refetch();
    wasStreaming.current = streaming;
  }, [streaming, refetch]);

  const change = useCallback(
    async (update: ConciergeChatSettingsUpdate) => {
      if (chatId === null) return;
      try {
        queryClient.setQueryData(queryKey, await updateConciergeChatSettings(chatId, update));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [chatId, queryClient, queryKey],
  );
  const folders = query.data?.workingFolders;
  return useMemo(
    () =>
      chatId === null
        ? undefined
        : {
            folders: folders ?? [],
            add: (folder: WorkingFolder) =>
              void change({ addWorkingFolders: [folderInput(folder)] }),
            remove: (folder: WorkingFolder) =>
              void change({ removeWorkingFolders: [folderInput(folder)] }),
          },
    [chatId, folders, change],
  );
}
