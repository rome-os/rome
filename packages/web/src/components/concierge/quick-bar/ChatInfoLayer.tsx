import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import type { ConciergeChatSettings, WorkingFolder } from "@rome/api-types/concierge";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ChatApiError, getChatSettings, updateChatSettings } from "@/lib/chat-api";
import { emitSessionsChanged } from "@/lib/session-events";
import { folderInput, isSettingsConflict, WorkingFoldersField } from "../ChatSettingsFields";

type FolderEdit = (current: WorkingFolder[]) => WorkingFolder[];

/**
 * Each chat's saves still running. They run one after another, each on what the
 * one before it stored, also when the layer or the chat was left and opened again.
 */
const savesOf = new Map<string, Promise<void>>();

function queueSave(chatId: string, save: () => Promise<void>) {
  const queued = (savesOf.get(chatId) ?? Promise.resolve()).then(save).finally(() => {
    if (savesOf.get(chatId) === queued) savesOf.delete(chatId);
  });
  savesOf.set(chatId, queued);
}

/** How often one folder edit is made again on a list someone else keeps changing. */
const EDIT_TRIES = 3;

/**
 * A Concierge chat's name and working folders, in the quick bar's layer. No
 * Save: a folder is stored as it is added or removed, and the name once its
 * field is left, by Enter, or as the layer closes. Escape puts the name back.
 */
export function ChatInfoLayer({
  chatId,
  keptName,
}: {
  chatId: string;
  /** The name of a chat that keeps it: the main chat or an app main chat. */
  keptName?: string;
}) {
  const { t } = useTranslation("chat");
  const nameId = useId();
  // What the server last answered.
  const [settings, setSettings] = useState<ConciergeChatSettings | null>(null);
  const stored = useRef<ConciergeChatSettings | null>(null);
  const showStored = useCallback((answer: ConciergeChatSettings) => {
    stored.current = answer;
    setSettings(answer);
  }, []);
  const [name, setName] = useState("");
  // Folder edits not stored yet. The list shows them made on the stored one, so
  // each is one addition or removal that keeps what someone else changed.
  const [edits, setEdits] = useState<FolderEdit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saves, setSaves] = useState<{ pending: number; saved: boolean }>({
    pending: 0,
    saved: false,
  });
  const mounted = useRef(true);
  // The name last sent, or as read. Leaving the field and closing the layer
  // both save, and the second finds nothing new.
  const askedName = useRef<string | null>(null);
  const nameRef = useRef("");
  nameRef.current = name;
  const nameField = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    (savesOf.get(chatId) ?? Promise.resolve())
      .then(() => getChatSettings(chatId))
      .then(
        (read) => {
          if (cancelled) return;
          showStored(read);
          askedName.current = read.name;
          setName(read.name);
        },
        () => {
          if (!cancelled) setError(t("chatSettings.loadFailed"));
        },
      );
    return () => {
      cancelled = true;
    };
  }, [chatId, t, showStored]);

  /** Runs `store` after the saves before it, and shows how it went. */
  const save = (store: () => Promise<void>, onFailed?: () => void) => {
    setError(null);
    setSaves((current) => ({ ...current, pending: current.pending + 1 }));
    queueSave(chatId, async () => {
      let saved = false;
      try {
        await store();
        // The chat list reads the name again.
        emitSessionsChanged();
        saved = true;
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : String(failure);
        // The layer may be gone by the time the server answers.
        if (mounted.current) setError(message);
        else toast.error(message);
        onFailed?.();
      } finally {
        setSaves((current) => ({ pending: current.pending - 1, saved }));
      }
    });
  };

  const canEdit = settings !== null && settings.canEdit !== false;
  const keepsName = keptName !== undefined || settings?.fixedName === true;

  const saveName = () => {
    const last = askedName.current;
    if (!canEdit || keepsName || last === null) return;
    const next = nameRef.current.trim();
    if (!next || next === last) {
      setName(last);
      return;
    }
    askedName.current = next;
    save(
      async () => showStored(await updateChatSettings(chatId, { name: next })),
      () => {
        if (askedName.current !== next) return;
        const before = stored.current?.name ?? "";
        askedName.current = before;
        setName((current) => (current.trim() === next ? before : current));
      },
    );
  };
  const saveNameRef = useRef(saveName);
  saveNameRef.current = saveName;
  useEffect(() => {
    // Escape closes the layer, which would save what was typed. The layer hears
    // the key on the document before the field does, so this hears it on the window.
    const putNameBack = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.activeElement !== nameField.current) return;
      nameRef.current = askedName.current ?? "";
      setName(nameRef.current);
    };
    mounted.current = true;
    window.addEventListener("keydown", putNameBack, true);
    return () => {
      mounted.current = false;
      window.removeEventListener("keydown", putNameBack, true);
      saveNameRef.current();
    };
  }, []);

  /** Stores `edit` made on the stored list, and again on the list as it is when someone changed it. */
  const storeFolders = async (edit: FolderEdit) => {
    for (let tries = 1; ; tries++) {
      const before = stored.current?.workingFolders ?? [];
      const next = edit(before);
      // Someone else made the same change.
      if (next.length === before.length) return;
      try {
        showStored(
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
        showStored(await getChatSettings(chatId));
      }
    }
  };
  const editFolders = (edit: FolderEdit) => {
    setEdits((current) => [...current, edit]);
    save(async () => {
      try {
        await storeFolders(edit);
      } finally {
        setEdits((current) => current.filter((other) => other !== edit));
      }
    });
  };
  const folders = edits.reduce((list, edit) => edit(list), settings?.workingFolders ?? []);

  return (
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-3 [&_h3]:text-aux [&_h3]:font-normal [&_h3]:text-muted-foreground">
      {settings?.owner || (settings && !canEdit) ? (
        <div className="flex flex-col gap-1 text-aux text-muted-foreground">
          {settings.owner ? (
            <p className="flex min-w-0 items-center gap-1">
              <UserRound className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                {t("chatSettings.ownerName", { owner: settings.owner })}
              </span>
            </p>
          ) : null}
          {canEdit ? null : <p>{t("chatSettings.readOnly")}</p>}
        </div>
      ) : null}
      <Field className="gap-2">
        <div className="flex items-center justify-between gap-3">
          <FieldLabel htmlFor={nameId} className="text-aux font-normal text-muted-foreground">
            {t("chatSettings.name")}
          </FieldLabel>
          <span role="status" className="flex items-center gap-1 text-aux text-muted-foreground">
            {saves.pending > 0 ? (
              t("concierge.quickBar.saving")
            ) : saves.saved && (keepsName || name.trim() === settings?.name) ? (
              <>
                <Check className="size-3.5" aria-hidden />
                {t("concierge.quickBar.saved")}
              </>
            ) : null}
          </span>
        </div>
        <Input
          ref={nameField}
          id={nameId}
          value={keptName ?? name}
          disabled={!canEdit || keepsName}
          onChange={(event) => setName(event.target.value)}
          onBlur={saveName}
          onKeyDown={(event) => {
            if (shouldSubmitOnEnter(event)) {
              event.preventDefault();
              saveName();
            }
          }}
        />
      </Field>
      <WorkingFoldersField
        singleColumn
        folders={folders}
        loading={!settings && !error}
        disabled={!settings}
        canEdit={settings === null || canEdit}
        onChange={editFolders}
      />
      {error ? (
        <p role="alert" className="text-ui text-destructive-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
