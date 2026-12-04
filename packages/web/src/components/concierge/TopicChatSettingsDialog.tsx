import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Laptop, Plus, X } from "lucide-react";
import type {
  TopicChatSettingsUpdate,
  WorkingFolder,
  WorkingFolderInput,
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
import { Field, FieldLabel } from "@/components/ui/field";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { nothingToPick, useProjectCreator } from "@/hooks/use-project-creator";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { ChatApiError, getTopicChatSettings, updateTopicChatSettings } from "@/lib/chat-api";
import { deviceFolderName } from "@/lib/device-folder";
import { emitSessionsChanged } from "@/lib/session-events";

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

/** Whether a 409 says the list changed since it was read, not that the chat is archived. */
function isConflict(failure: ChatApiError): boolean {
  const payload = failure.payload as { code?: unknown } | null | undefined;
  return payload?.code === "conflict";
}

interface TopicChatSettingsDialogProps {
  open: boolean;
  chatId: string;
  onClose: () => void;
}

/**
 * A topic chat's Settings: its name and its working folders, the places its
 * tasks can work in (docs/domains/chats.md#working-folder). The Concierge's
 * `topic_update` changes the same settings. Saving sends only what the owner
 * changed: a changed list goes whole, with the list as the dialog read it, so
 * a change the Concierge made meanwhile is never overwritten. The server
 * checks a newly added device folder and answers why it cannot use it.
 */
export function TopicChatSettingsDialog({ open, chatId, onClose }: TopicChatSettingsDialogProps) {
  const { t } = useTranslation("chat");
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  // The settings as last read, which a save compares against.
  const readRef = useRef<{ name: string; folders: WorkingFolderInput[] }>({
    name: "",
    folders: [],
  });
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
    setError(null);
    setPickerOpen(false);
    getTopicChatSettings(chatId)
      .then((settings) => {
        if (cancelled) return;
        readRef.current = {
          name: settings.name,
          folders: settings.workingFolders.map(inputOf),
        };
        setName(settings.name);
        setFolders(settings.workingFolders);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setError(t("topicSettings.loadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [open, chatId, t]);

  // The name field is disabled until the settings arrive, so it takes the
  // focus once they do.
  useEffect(() => {
    if (open && loaded) nameRef.current?.focus();
  }, [open, loaded]);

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
      : t("topicSettings.pathOnDevice", { path: row.path, device: row.deviceName });
  // A cell names a folder as briefly as a project: its last segment and device.
  const labelOf = (row: FolderRow) =>
    row.kind === "project"
      ? projectLabel(row.path)
      : t("topicSettings.onDevice", {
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

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("topicSettings.nameRequired"));
      return;
    }
    const read = readRef.current;
    const nextFolders = folders.map(inputOf);
    const update: TopicChatSettingsUpdate = {
      ...(trimmed !== read.name ? { name: trimmed } : {}),
      ...(JSON.stringify(nextFolders) !== JSON.stringify(read.folders)
        ? { workingFolders: nextFolders, expectedWorkingFolders: read.folders }
        : {}),
    };
    if (Object.keys(update).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await updateTopicChatSettings(chatId, update);
      // The chat list and the header read the name again.
      emitSessionsChanged();
      onClose();
    } catch (failure) {
      if (failure instanceof ChatApiError && failure.status === 409 && isConflict(failure)) {
        // Someone changed the list meanwhile: show theirs, keep the name typed.
        try {
          const settings = await getTopicChatSettings(chatId);
          readRef.current = {
            name: settings.name,
            folders: settings.workingFolders.map(inputOf),
          };
          setFolders(settings.workingFolders);
          setError(t("topicSettings.changedMeanwhile"));
        } catch {
          setError(t("topicSettings.loadFailed"));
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
      initialFocusRef={nameRef}
      aria-describedby={error ? errorId : undefined}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <DialogHeader onClose={onClose} closeLabel={t("topicSettings.cancel")}>
          <DialogTitle>{t("topicSettings.title")}</DialogTitle>
          <DialogDescription className="sr-only">{t("topicSettings.title")}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-5">
          <Field>
            <FieldLabel htmlFor={`${errorId}-name`}>{t("topicSettings.name")}</FieldLabel>
            <Input
              ref={nameRef}
              id={`${errorId}-name`}
              value={name}
              disabled={!loaded}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <section aria-labelledby={`${errorId}-folders`} className="flex flex-col gap-2">
            <h3 id={`${errorId}-folders`} className="text-ui font-medium text-foreground">
              {t("topicSettings.folders")}
            </h3>
            {!loaded && !error ? (
              <Skeleton className="h-[var(--control-h-md)] w-full" />
            ) : folders.length === 0 ? (
              <p className="text-ui text-subtle-foreground">{t("topicSettings.noFolders")}</p>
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
                      <IconButton
                        size="sm"
                        label={t("topicSettings.remove", { folder: label })}
                        icon={<X aria-hidden />}
                        onClick={() =>
                          setFolders((current) => current.filter((_, at) => at !== index))
                        }
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="relative">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!loaded}
                onClick={() => setPickerOpen((value) => !value)}
              >
                <Plus aria-hidden />
                {t("topicSettings.addFolder")}
              </Button>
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
          {error ? (
            <p id={errorId} role="alert" className="text-ui text-destructive-fg">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("topicSettings.cancel")}
          </Button>
          <Button type="submit" disabled={!loaded || saving}>
            {t("topicSettings.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
