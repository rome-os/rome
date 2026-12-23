import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { UserRound } from "lucide-react";
import type {
  ConciergeChatSettings,
  ConciergeChatSettingsUpdate,
  WorkingFolder,
  WorkingFolderInput,
} from "@rome/api-types/concierge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { DEFAULT_LARGE_MODEL_SELECTION } from "@/lib/chat-constants";
import {
  ChatApiError,
  getChatSettings,
  getSession,
  updateChatSettings,
  updateSessionModel,
} from "@/lib/chat-api";
import { ModelSelectorMenu } from "@/components/chat/composer/ModelSelectorMenu";
import { autoRowModel, shownSelection } from "@/components/chat/use-session-identity";
import { useAutoModelName, useSignedInProviders } from "@/hooks/use-default-provider";
import { emitSessionsChanged } from "@/lib/session-events";
import { folderInput, isSettingsConflict, WorkingFoldersField } from "./ChatSettingsFields";
import { savesDone } from "./chat-settings-saves";

/** The settings as last read, which a save compares against. */
interface Read {
  name: string;
  folders: WorkingFolderInput[];
}

interface ChatSettingsDialogProps {
  open: boolean;
  chatId: string;
  /** The main chat, whose name stays "Main chat". */
  main?: boolean;
  /** An app main chat's app, whose name it keeps (docs/domains/chats.md#app-main-chat). */
  appName?: string;
  /**
   * A chat on a connection's platform, such as `discord`
   * (docs/domains/chats.md#chat-on-a-connection): its settings are the whole
   * chat's, for everyone in it, which the dialog says.
   */
  connectionPlatform?: string;
  onClose: () => void;
}

/**
 * A Concierge chat's Settings, the main chat's or a topic chat's: its name,
 * its working folders, the places its tasks can work in
 * (docs/domains/chats.md#working-folder), and its memory file, to read:
 * agents and the Memory page change it (docs/domains/chats.md#chat-memory).
 * The main chat keeps its name, and an app main chat its app's.
 * The Concierge's `topic_update` changes the name and the folders too.
 * Changes wait until Save, which sends only what the owner changed: a changed
 * list goes whole, with what the dialog read, so a change made meanwhile is
 * never overwritten. The server checks a newly added device folder and answers why it cannot use it. One rule
 * covers every setting (docs/domains/chats.md#chat-settings): the server's
 * `canEdit` says whether the caller edits them, and someone who may not sees
 * them all read-only, with no Save. Another owner's chat names its owner.
 */
export function ChatSettingsDialog({
  open,
  chatId,
  main = false,
  appName,
  connectionPlatform,
  onClose,
}: ChatSettingsDialogProps) {
  const keptName = main ? undefined : appName;
  // A chat the server says keeps its name, such as a chat on a connection,
  // which keeps its platform's.
  const [fixedName, setFixedName] = useState(false);
  const keepsName = main || keptName !== undefined || fixedName;
  const { t } = useTranslation("chat");
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const addFolderRef = useRef<HTMLButtonElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<WorkingFolder[]>([]);
  const [memory, setMemory] = useState<ConciergeChatSettings["memory"]>();
  const [canEdit, setCanEdit] = useState(true);
  // Another owner's name, when the chat is not the caller's.
  const [owner, setOwner] = useState<string | null>(null);
  // The chat's model, as its composer's picker sets it; Auto lets Rome choose.
  const [model, setModel] = useState<string | null>(null);
  const modelReadRef = useRef<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const signedIn = useSignedInProviders();
  // The model the chat runs on Auto, as read, which Auto's row names.
  const [readModel, setReadModel] = useState<{ autoModel?: string | null }>();
  const autoModelName = useAutoModelName(readModel);
  const readRef = useRef<Read>({ name: "", folders: [] });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoaded(false);
    setOwner(null);
    setCanEdit(true);
    setError(null);
    setMemory(undefined);
    setModel(null);
    setReadModel(undefined);
    getSession(chatId)
      .then((session) => {
        if (cancelled) return;
        // As the composer shows it: Auto while the chat follows the default,
        // even when Rome stored the model it runs.
        const picked = shownSelection(session) ?? DEFAULT_LARGE_MODEL_SELECTION;
        modelReadRef.current = picked;
        setModel(picked);
        setReadModel({ autoModel: autoRowModel(session) });
      })
      .catch(() => {});
    savesDone(chatId)
      .then(() => getChatSettings(chatId))
      .then((settings) => {
        if (cancelled) return;
        readRef.current = {
          name: settings.name,
          folders: settings.workingFolders.map(folderInput),
        };
        setName(settings.name);
        setFolders(settings.workingFolders);
        setMemory(settings.memory);
        setCanEdit(settings.canEdit !== false);
        setOwner(settings.owner ?? null);
        setFixedName(settings.fixedName === true);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setError(t("chatSettings.loadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [open, chatId, t]);

  // The first field is disabled until the settings arrive, so it takes the
  // focus once they do: a topic chat's name, the main chat's folders.
  useEffect(() => {
    if (!open || !loaded) return;
    (keepsName ? addFolderRef : nameRef).current?.focus();
  }, [open, loaded, keepsName]);

  const save = async () => {
    const trimmed = name.trim();
    if (!keepsName && !trimmed) {
      setError(t("chatSettings.nameRequired"));
      return;
    }
    const read = readRef.current;
    const nextFolders = folders.map(folderInput);
    const update: ConciergeChatSettingsUpdate = {
      ...(!keepsName && trimmed !== read.name ? { name: trimmed } : {}),
      ...(JSON.stringify(nextFolders) !== JSON.stringify(read.folders)
        ? { workingFolders: nextFolders, expectedWorkingFolders: read.folders }
        : {}),
    };
    const nextModel = canEdit && model !== null && model !== modelReadRef.current ? model : null;
    if (Object.keys(update).length === 0 && nextModel === null) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (Object.keys(update).length > 0) await updateChatSettings(chatId, update);
      if (nextModel !== null) {
        await updateSessionModel(chatId, nextModel);
        modelReadRef.current = nextModel;
      }
      // The chat list and the header read the name again.
      emitSessionsChanged();
      onClose();
    } catch (failure) {
      if (
        failure instanceof ChatApiError &&
        failure.status === 409 &&
        isSettingsConflict(failure)
      ) {
        // Someone changed the folders meanwhile: show them as they now are,
        // and keep every other edit.
        try {
          const settings = await getChatSettings(chatId);
          setFolders(settings.workingFolders);
          setMemory(settings.memory);
          readRef.current = {
            name: read.name,
            folders: settings.workingFolders.map(folderInput),
          };
          setError(t("chatSettings.changedMeanwhile"));
        } catch {
          setError(t("chatSettings.loadFailed"));
        }
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      initialFocusRef={keepsName ? addFolderRef : nameRef}
      aria-describedby={error ? errorId : undefined}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogHeader onClose={onClose} closeLabel={t("chatSettings.cancel")}>
          {/* A chat on a connection is no topic: its Settings are only Settings. */}
          <DialogTitle>
            {main || connectionPlatform ? t("chatSettings.mainTitle") : t("chatSettings.title")}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {main || connectionPlatform ? t("chatSettings.mainTitle") : t("chatSettings.title")}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-5">
          {/* Whose chat it is, when it is not the caller's, and why someone
              who may not edit it sees it read-only. */}
          {owner || !canEdit ? (
            <div
              className="flex flex-col gap-1 rounded-8 bg-muted px-3 py-2"
              data-chat-settings-owner
            >
              {owner ? (
                <p className="flex min-w-0 items-center gap-2 text-ui text-foreground">
                  <UserRound className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                  <span className="truncate">{t("chatSettings.ownerName", { owner })}</span>
                </p>
              ) : null}
              {canEdit ? null : (
                <p className="text-aux text-muted-foreground">{t("chatSettings.readOnly")}</p>
              )}
            </div>
          ) : null}
          <Field>
            <FieldLabel htmlFor={`${errorId}-name`}>{t("chatSettings.name")}</FieldLabel>
            {/* The main chat, an app main chat and a chat on a connection keep
                their names, shown greyed out. */}
            <Input
              ref={nameRef}
              id={`${errorId}-name`}
              value={main ? t("recentChats.mainChat", { ns: "common" }) : (keptName ?? name)}
              disabled={!loaded || keepsName || !canEdit}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          {/* The same picker as a topic chat's composer, and the same pick. */}
          <Field>
            <FieldLabel>{t("chatSettings.model")}</FieldLabel>
            {model === null ? (
              <Skeleton className="h-[var(--control-h-md)] w-full" />
            ) : (
              <div data-chat-settings-model>
                <ModelSelectorMenu
                  appearance="field"
                  open={modelMenuOpen}
                  onOpenChange={setModelMenuOpen}
                  value={model}
                  onChange={setModel}
                  disabled={!loaded || !canEdit}
                  signedIn={signedIn}
                  autoModelName={autoModelName}
                />
              </div>
            )}
          </Field>
          <WorkingFoldersField
            ref={addFolderRef}
            folders={folders}
            loading={!loaded && !error}
            disabled={!loaded}
            canEdit={canEdit}
            onChange={setFolders}
          />
          <Separator />
          {/* Read here, changed by asking Rome or on the Memory page. */}
          <section aria-labelledby={`${errorId}-memory`} className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <h3 id={`${errorId}-memory`} className="text-ui font-medium text-foreground">
                {t("chatSettings.memory")}
              </h3>
              {memory?.content ? (
                <Link
                  to={`/${memory.path}`}
                  onClick={onClose}
                  className="text-aux text-primary-text hover:underline"
                >
                  {t("chatSettings.openMemory")}
                </Link>
              ) : null}
            </div>
            {!loaded && !error ? (
              <Skeleton className="h-[var(--control-h-md)] w-full" />
            ) : memory?.content ? (
              <div
                // The keyboard scrolls it.
                tabIndex={0}
                role="region"
                aria-labelledby={`${errorId}-memory`}
                className="max-h-64 overflow-y-auto rounded-8 border border-border px-3 py-2 text-ui break-words whitespace-pre-wrap text-foreground"
                data-chat-memory
              >
                {memory.content}
              </div>
            ) : loaded ? (
              <p className="text-ui text-subtle-foreground">{t("chatSettings.noMemory")}</p>
            ) : null}
          </section>
          {error ? (
            <p id={errorId} role="alert" className="text-ui text-destructive-fg">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("chatSettings.cancel")}
          </Button>
          {canEdit ? (
            <Button type="submit" disabled={!loaded || saving}>
              {t("chatSettings.save")}
            </Button>
          ) : null}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
