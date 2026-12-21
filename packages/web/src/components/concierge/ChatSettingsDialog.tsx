import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Laptop, Plus, UserRound, X } from "lucide-react";
import {
  CHAT_DECISIONS_MAX,
  type ChatDecision,
  type ConciergeChatSettingsUpdate,
  type WorkingFolder,
  type WorkingFolderInput,
} from "@rome/api-types/concierge";
import { ProjectSelector } from "@/components/project-selector";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { nothingToPick, useProjectCreator } from "@/hooks/use-project-creator";
import { DEFAULT_LARGE_MODEL_SELECTION, DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import {
  ChatApiError,
  getChatSettings,
  getSession,
  updateChatSettings,
  updateSessionModel,
} from "@/lib/chat-api";
import { ModelSelectorMenu } from "@/components/chat/composer/ModelSelectorMenu";
import { shownSelection } from "@/components/chat/use-session-identity";
import { useAutoModelName, useSignedInProviders } from "@/hooks/use-default-provider";
import { deviceFolderName } from "@/lib/device-folder";
import { emitSessionsChanged } from "@/lib/session-events";

/** The longest notes a chat keeps, in characters, as the server counts them. */
const NOTES_MAX_CHARS = 2000;
/** From this many characters the notes show their count. */
const NOTES_COUNT_FROM = 1800;

/** A working folder in the dialog: as stored, or just picked. */
type FolderRow = WorkingFolder;

function sameFolder(a: FolderRow, b: FolderRow): boolean {
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.path === b.path;
  }
  return a.deviceId === b.deviceId && a.path === b.path;
}

function inputOf(row: FolderRow): WorkingFolderInput {
  return row.kind === "project"
    ? { kind: "project", path: row.path }
    : { kind: "device", deviceId: row.deviceId, path: row.path };
}

/** Whether a 409 says the settings changed since they were read, not that the chat is archived. */
function isConflict(failure: ChatApiError): boolean {
  const payload = failure.payload as { code?: unknown } | null | undefined;
  return payload?.code === "conflict";
}

/** Characters as the server counts them: code points, so an emoji is one. */
const lengthOf = (text: string) => Array.from(text).length;

/** The settings as last read, which a save compares against. */
interface Read {
  name: string;
  folders: WorkingFolderInput[];
  notes: string;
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
 * (docs/domains/chats.md#working-folder), and its instructions, the owner's
 * notes and the decisions the Concierge recorded
 * (docs/domains/chats.md#chat-instructions). The main chat keeps its name,
 * and an app main chat its app's.
 * The Concierge's `topic_update` changes the same settings. Changes wait
 * until Save, which sends only what the owner changed: a changed list or
 * notes go whole, with what the dialog read, so a change made meanwhile is
 * never overwritten; a removed decision goes by its id. The server checks a
 * newly added device folder and answers why it cannot use it. One rule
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
  const { t, i18n } = useTranslation("chat");
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const notesRef = useRef<HTMLTextAreaElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [notes, setNotes] = useState("");
  const [decisions, setDecisions] = useState<ChatDecision[]>([]);
  // Decisions taken out here, which go on Save.
  const [removed, setRemoved] = useState<string[]>([]);
  const [canEdit, setCanEdit] = useState(true);
  // Another owner's name, when the chat is not the caller's.
  const [owner, setOwner] = useState<string | null>(null);
  // The chat's model, as its composer's picker sets it; Auto lets Rome choose.
  const [model, setModel] = useState<string | null>(null);
  const modelReadRef = useRef<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const signedIn = useSignedInProviders();
  // The chat's model as read, and the model its next turn runs, which Auto names.
  const [readModel, setReadModel] = useState<{ value: string; nextModel?: string | null }>();
  const autoModelName = useAutoModelName(readModel);
  const readRef = useRef<Read>({ name: "", folders: [], notes: "" });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const locations = useChatLocations(open);
  const creator = useProjectCreator({
    menuOpen: pickerOpen,
    onCreated: (project) => add({ kind: "project", path: project.name }),
    startOnForm: nothingToPick(locations.query.data),
  });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoaded(false);
    setOwner(null);
    setCanEdit(true);
    setError(null);
    setPickerOpen(false);
    setRemoved([]);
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
        // A chat held on a provider shows Auto too: its Auto names none.
        setReadModel({
          value: picked,
          nextModel: session?.followsDefault === false ? null : session?.nextModel,
        });
      })
      .catch(() => {});
    getChatSettings(chatId)
      .then((settings) => {
        if (cancelled) return;
        readRef.current = {
          name: settings.name,
          folders: settings.workingFolders.map(inputOf),
          notes: settings.notes ?? "",
        };
        setName(settings.name);
        setFolders(settings.workingFolders);
        setNotes(settings.notes ?? "");
        setDecisions(settings.decisions ?? []);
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
  // focus once they do: a topic chat's name, the main chat's notes.
  useEffect(() => {
    if (!open || !loaded) return;
    (keepsName ? notesRef : nameRef).current?.focus();
  }, [open, loaded, keepsName]);

  const projectLabel = (path: string) => {
    const project = locations.query.data?.projects.projects.find(
      (candidate) => candidate.name === path,
    );
    return project?.displayName ?? getProjectDisplayName(path);
  };
  // The whole place, as a cell's tooltip shows it: a project's folder on
  // Rome, or the folder's path and its device.
  const pathOf = (row: FolderRow) =>
    row.kind === "project"
      ? (locations.query.data?.projects.projects.find((candidate) => candidate.name === row.path)
          ?.path ?? row.path)
      : t("chatSettings.pathOnDevice", { path: row.path, device: row.deviceName });
  // A cell names a folder as briefly as a project: its last segment and device.
  const labelOf = (row: FolderRow) =>
    row.kind === "project"
      ? projectLabel(row.path)
      : t("chatSettings.onDevice", {
          folder: deviceFolderName(row.path),
          device: row.deviceName,
        });

  const add = (row: FolderRow) => {
    setFolders((current) =>
      current.some((other) => sameFolder(other, row)) ? current : [...current, row],
    );
    setPickerOpen(false);
    setSearch("");
  };

  const notesLength = lengthOf(notes.trim());
  const notesTooLong = notesLength > NOTES_MAX_CHARS;
  const format = (count: number) => count.toLocaleString(i18n.language);
  // Newest first; the ones taken out here are gone until Cancel.
  const shown = decisions
    .filter((decision) => !removed.includes(decision.id))
    .sort((a, b) => b.at.localeCompare(a.at));
  const thisYear = new Date().getFullYear();
  const dateOf = (at: string) => {
    const date = new Date(at);
    return new Intl.DateTimeFormat(i18n.language, {
      month: "short",
      day: "numeric",
      ...(date.getFullYear() === thisYear ? {} : { year: "numeric" }),
    }).format(date);
  };

  const save = async () => {
    const trimmed = name.trim();
    if (!keepsName && !trimmed) {
      setError(t("chatSettings.nameRequired"));
      return;
    }
    if (notesTooLong) return;
    const read = readRef.current;
    const nextFolders = folders.map(inputOf);
    const nextNotes = notes.trim();
    const update: ConciergeChatSettingsUpdate = {
      ...(!keepsName && trimmed !== read.name ? { name: trimmed } : {}),
      ...(JSON.stringify(nextFolders) !== JSON.stringify(read.folders)
        ? { workingFolders: nextFolders, expectedWorkingFolders: read.folders }
        : {}),
      ...(canEdit && nextNotes !== read.notes
        ? { notes: nextNotes, expectedNotes: read.notes }
        : {}),
      ...(canEdit && removed.length > 0 ? { removeDecisions: removed } : {}),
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
      if (failure instanceof ChatApiError && failure.status === 409 && isConflict(failure)) {
        // Someone changed the folders or the notes meanwhile: show what
        // changed as it now is, and keep every other edit.
        try {
          const settings = await getChatSettings(chatId);
          const now = settings.workingFolders.map(inputOf);
          const nowNotes = settings.notes ?? "";
          if (JSON.stringify(now) !== JSON.stringify(read.folders)) {
            setFolders(settings.workingFolders);
          }
          if (nowNotes !== read.notes) setNotes(nowNotes);
          setDecisions(settings.decisions ?? []);
          readRef.current = { name: read.name, folders: now, notes: nowNotes };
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
      initialFocusRef={keepsName ? notesRef : nameRef}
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
          <section aria-labelledby={`${errorId}-folders`} className="flex flex-col gap-2">
            <h3 id={`${errorId}-folders`} className="text-ui font-medium text-foreground">
              {t("chatSettings.folders")}
            </h3>
            {!loaded && !error ? (
              <Skeleton className="h-[var(--control-h-md)] w-full" />
            ) : folders.length === 0 ? (
              <p className="text-ui text-subtle-foreground">{t("chatSettings.noFolders")}</p>
            ) : (
              // Two folders a row, one on a phone; a long name ends in an
              // ellipsis, and its title holds the whole path.
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-working-folders>
                {folders.map((row, index) => {
                  const label = labelOf(row);
                  return (
                    <li
                      key={
                        row.kind === "project" ? `p:${row.path}` : `d:${row.deviceId}:${row.path}`
                      }
                      className="flex min-w-0 items-center gap-2 rounded-8 border border-border py-1 pr-1 pl-3"
                    >
                      {row.kind === "device" ? (
                        <Laptop className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                      ) : (
                        <Folder className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                      )}
                      <span className="min-w-0 flex-1 truncate text-ui" title={pathOf(row)}>
                        {label}
                      </span>
                      {canEdit ? (
                        <IconButton
                          size="sm"
                          label={t("chatSettings.remove", { folder: label })}
                          icon={<X aria-hidden />}
                          onClick={() =>
                            setFolders((current) => current.filter((_, at) => at !== index))
                          }
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="relative">
              {canEdit ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!loaded}
                  onClick={() => setPickerOpen((value) => !value)}
                >
                  <Plus aria-hidden />
                  {t("chatSettings.addFolder")}
                </Button>
              ) : null}
              <ProjectSelector
                hideTrigger
                modal
                t={t}
                projectCatalog={locations.query.data?.projects ?? null}
                projectsLoading={locations.query.isPending}
                projectsError={
                  creator.error ??
                  (locations.query.error && !locations.query.data
                    ? t("project.errors.loadFailed")
                    : null)
                }
                {...creator.selectorProps}
                devices={locations.query.data?.devices ?? null}
                draftProjectName={DEFAULT_PROJECT_NAME}
                draftProjectLabel={DEFAULT_PROJECT_NAME}
                defaultProjectName={DEFAULT_PROJECT_NAME}
                menuOpen={pickerOpen}
                searchQuery={search}
                setSearchQuery={setSearch}
                onToggleMenu={() => {
                  setPickerOpen((value) => !value);
                  setSearch("");
                }}
                onPickProject={(picked) => {
                  // The default project is "no folder": nothing to add.
                  if (picked === DEFAULT_PROJECT_NAME) {
                    setPickerOpen(false);
                    return;
                  }
                  add({ kind: "project", path: picked });
                }}
                onPickDeviceFolder={(picked) =>
                  add({
                    kind: "device",
                    deviceId: picked.deviceId,
                    deviceName: picked.deviceName,
                    platform: null,
                    path: picked.path,
                  })
                }
              />
              {creator.connectDialog}
            </div>
          </section>
          <Separator />
          <section aria-labelledby={`${errorId}-instructions`} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h3 id={`${errorId}-instructions`} className="text-ui font-medium text-foreground">
                {t("chatSettings.instructions")}
              </h3>
            </div>
            <Field>
              <FieldLabel htmlFor={`${errorId}-notes`}>{t("chatSettings.notes")}</FieldLabel>
              {/* Four lines to start, taller by its corner handle. */}
              <Textarea
                ref={notesRef}
                id={`${errorId}-notes`}
                rows={4}
                className="field-sizing-fixed resize-y"
                value={notes}
                placeholder={t("chatSettings.notesPlaceholder")}
                disabled={!loaded}
                readOnly={!canEdit}
                aria-invalid={notesTooLong || undefined}
                aria-describedby={notesTooLong ? `${errorId}-notes-length` : undefined}
                onChange={(event) => setNotes(event.target.value)}
              />
              {notesTooLong || notesLength > NOTES_COUNT_FROM ? (
                <div className="flex items-start gap-3">
                  {notesTooLong ? (
                    <p
                      id={`${errorId}-notes-length`}
                      className="flex-1 text-aux text-destructive-fg"
                    >
                      {t("chatSettings.notesTooLong", { max: format(NOTES_MAX_CHARS) })}
                    </p>
                  ) : null}
                  <p className="ml-auto text-aux text-muted-foreground tabular-nums">
                    {format(notesLength)} / {format(NOTES_MAX_CHARS)}
                  </p>
                </div>
              ) : null}
            </Field>
            {/* Shown only while the chat keeps decisions: none, no block. */}
            {loaded && shown.length > 0 ? (
              <div className="flex flex-col gap-1">
                <h4 id={`${errorId}-decisions`} className="text-ui text-foreground">
                  {t("chatSettings.decisions")}
                </h4>
                <ul
                  aria-labelledby={`${errorId}-decisions`}
                  className="flex flex-col border-y border-border divide-y divide-border"
                  data-decisions
                >
                  {shown.map((decision) => (
                    <li key={decision.id} className="flex items-start gap-2 py-3">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="text-ui text-foreground">{decision.text}</span>
                        <span className="text-aux text-muted-foreground">
                          {t("chatSettings.decisionSource", {
                            source: decision.source,
                            date: dateOf(decision.at),
                          })}
                        </span>
                      </div>
                      {canEdit ? (
                        <IconButton
                          size="sm"
                          label={t("chatSettings.removeDecision", { decision: decision.text })}
                          icon={<X aria-hidden />}
                          onClick={() => setRemoved((current) => [...current, decision.id])}
                        />
                      ) : null}
                    </li>
                  ))}
                </ul>
                {shown.length >= CHAT_DECISIONS_MAX ? (
                  <FieldDescription>
                    {t("chatSettings.decisionsFull", { max: CHAT_DECISIONS_MAX })}
                  </FieldDescription>
                ) : null}
              </div>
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
            <Button type="submit" disabled={!loaded || saving || notesTooLong}>
              {t("chatSettings.save")}
            </Button>
          ) : null}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
