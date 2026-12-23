import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import type {
  ConciergeChatSettings,
  ConciergeChatSettingsUpdate,
  WorkingFolder,
} from "@rome/api-types/concierge";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ChatApiError, getChatSettings, updateChatSettings } from "@/lib/chat-api";
import { emitSessionsChanged } from "@/lib/session-events";
import { folderInput, isSettingsConflict, WorkingFoldersField } from "../ChatSettingsFields";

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
  const [settings, setSettings] = useState<ConciergeChatSettings | null>(null);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<WorkingFolder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saves, setSaves] = useState<{ pending: number; saved: boolean }>({
    pending: 0,
    saved: false,
  });
  const mounted = useRef(true);
  // What the server last answered, which a save compares against and a failed
  // one goes back to.
  const stored = useRef<ConciergeChatSettings | null>(null);
  // Saves run one after another, so a folder list always goes with the list
  // the save before it stored.
  const queue = useRef(Promise.resolve());
  // The latest folder edit. Only its answer redraws the list, and a failed
  // one drops the edits made on top of it.
  const folderEdit = useRef(0);
  // The name last sent, or as read. Leaving the field and closing the layer
  // both save, and the second finds nothing new.
  const askedName = useRef<string | null>(null);
  const nameRef = useRef("");
  nameRef.current = name;

  // The list as it is now, for an edit that ends after others or after the layer closed.
  const foldersRef = useRef<WorkingFolder[]>([]);
  const showFolders = useCallback((next: WorkingFolder[]) => {
    foldersRef.current = next;
    setFolders(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    getChatSettings(chatId).then(
      (read) => {
        if (cancelled) return;
        stored.current = read;
        setSettings(read);
        askedName.current = read.name;
        setName(read.name);
        showFolders(read.workingFolders);
      },
      () => {
        if (!cancelled) setError(t("chatSettings.loadFailed"));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [chatId, t, showFolders]);

  /** Stores `update()` after the saves before it. `onFailed` puts back what was shown. */
  const save = (
    update: () => ConciergeChatSettingsUpdate | null,
    onSaved: (saved: ConciergeChatSettings) => void,
    onFailed: () => void | Promise<void>,
  ) => {
    setError(null);
    setSaves((current) => ({ ...current, pending: current.pending + 1 }));
    queue.current = queue.current.then(async () => {
      // A save with nothing left to send leaves what the last one said.
      let ok: boolean | null = null;
      try {
        const change = update();
        if (change) {
          const saved = await updateChatSettings(chatId, change);
          stored.current = saved;
          onSaved(saved);
          // The chat list and the bar read the name again.
          emitSessionsChanged();
          ok = true;
        }
      } catch (failure) {
        ok = false;
        const message =
          failure instanceof ChatApiError && failure.status === 409 && isSettingsConflict(failure)
            ? t("concierge.quickBar.foldersChanged")
            : failure instanceof Error
              ? failure.message
              : String(failure);
        // The layer may be gone by the time the server answers.
        if (mounted.current) setError(message);
        else toast.error(message);
        await onFailed();
      } finally {
        setSaves((current) => ({ pending: current.pending - 1, saved: ok ?? current.saved }));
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
      () => ({ name: next }),
      () => {},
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
    mounted.current = true;
    return () => {
      mounted.current = false;
      saveNameRef.current();
    };
  }, []);

  const saveFolders = (update: (current: WorkingFolder[]) => WorkingFolder[]) => {
    const next = update(foldersRef.current);
    if (next === foldersRef.current) return;
    const edit = ++folderEdit.current;
    showFolders(next);
    save(
      () =>
        edit < folderEdit.current
          ? null
          : {
              workingFolders: next.map(folderInput),
              expectedWorkingFolders: (stored.current?.workingFolders ?? []).map(folderInput),
            },
      (saved) => {
        if (edit === folderEdit.current) showFolders(saved.workingFolders);
      },
      async () => {
        // Edits made on top of this one hold the folder that failed.
        folderEdit.current++;
        const now = await getChatSettings(chatId).catch(() => stored.current);
        if (!now) return;
        stored.current = now;
        showFolders(now.workingFolders);
      },
    );
  };

  return (
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-3 [&_h3]:text-aux [&_h3]:font-normal [&_h3]:text-muted-foreground">
      {settings?.owner || (settings && !canEdit) ? (
        <div className="flex flex-col gap-1 text-aux text-muted-foreground">
          {settings.owner ? (
            <p className="flex min-w-0 items-center gap-1.5">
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
            ) : saves.saved ? (
              <>
                <Check className="size-3.5" aria-hidden />
                {t("concierge.quickBar.saved")}
              </>
            ) : null}
          </span>
        </div>
        <Input
          id={nameId}
          value={keptName ?? name}
          disabled={!canEdit || keepsName}
          onChange={(event) => setName(event.target.value)}
          onBlur={saveName}
          onKeyDown={(event) => {
            if (shouldSubmitOnEnter(event)) {
              event.preventDefault();
              saveName();
            } else if (event.key === "Escape") {
              // It closes the layer too, which would save what was typed.
              nameRef.current = askedName.current ?? "";
              setName(nameRef.current);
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
        onChange={saveFolders}
      />
      {error ? (
        <p role="alert" className="text-ui text-destructive-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
