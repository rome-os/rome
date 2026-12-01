import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Laptop, Plus, X } from "lucide-react";
import type { WorkingFolder, WorkingFolderInput } from "@rome/api-types/concierge";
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
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { getTopicChatSettings, updateTopicChatSettings } from "@/lib/chat-api";
import { tildePath } from "@/lib/device-folder";
import { emitSessionsChanged } from "@/lib/session-events";

/** A working folder in the dialog: as stored, or just picked, with the home the picker learned. */
type FolderRow = WorkingFolder & { home?: string | null };

function sameFolder(a: FolderRow, b: FolderRow): boolean {
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.path === b.path;
  }
  return a.deviceId === b.deviceId && a.path === b.path;
}

function inputOf(row: FolderRow): WorkingFolderInput {
  const note = row.note?.trim() || undefined;
  return row.kind === "project"
    ? { kind: "project", path: row.path, ...(note ? { note } : {}) }
    : { kind: "device", deviceId: row.deviceId, path: row.path, ...(note ? { note } : {}) };
}

interface TopicChatSettingsDialogProps {
  open: boolean;
  chatId: string;
  onClose: () => void;
}

/**
 * A topic chat's Settings: its name and its working folders, the places its
 * tasks can work in (docs/domains/chats.md#working-folder). The Concierge's
 * `topic_update` changes the same settings. Saving sends the whole list; the
 * server checks a newly added device folder and answers why it cannot use it.
 */
export function TopicChatSettingsDialog({ open, chatId, onClose }: TopicChatSettingsDialogProps) {
  const { t } = useTranslation("chat");
  const errorId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const locations = useChatLocations(open);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoaded(false);
    setError(null);
    setPickerOpen(false);
    getTopicChatSettings(chatId)
      .then((settings) => {
        if (cancelled) return;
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

  const projectLabel = (path: string) => {
    const project = locations.query.data?.projects.projects.find(
      (candidate) => candidate.name === path,
    );
    return project?.displayName ?? getProjectDisplayName(path);
  };
  const labelOf = (row: FolderRow) =>
    row.kind === "project"
      ? projectLabel(row.path)
      : t("topicSettings.onDevice", {
          folder: row.home ? tildePath(row.path, row.home) : row.path,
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
    setSaving(true);
    setError(null);
    try {
      await updateTopicChatSettings(chatId, {
        name: trimmed,
        workingFolders: folders.map(inputOf),
      });
      // The chat list and the header read the name again.
      emitSessionsChanged();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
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
            <div>
              <h3 id={`${errorId}-folders`} className="text-ui font-medium text-foreground">
                {t("topicSettings.folders")}
              </h3>
              <p className="text-ui text-muted-foreground">{t("topicSettings.foldersHint")}</p>
            </div>
            {!loaded && !error ? (
              <Skeleton className="h-[var(--control-h-md)] w-full" />
            ) : folders.length === 0 ? (
              <p className="text-ui text-subtle-foreground">{t("topicSettings.noFolders")}</p>
            ) : (
              <ul className="flex flex-col gap-2" data-working-folders>
                {folders.map((row, index) => {
                  const label = labelOf(row);
                  return (
                    <li
                      key={
                        row.kind === "project" ? `p:${row.path}` : `d:${row.deviceId}:${row.path}`
                      }
                      className="flex flex-col gap-1.5 rounded-8 border border-border px-3 py-2"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {row.kind === "device" ? (
                          <Laptop className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                        ) : (
                          <Folder className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                        )}
                        <span className="min-w-0 flex-1 truncate text-ui" title={row.path}>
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
                      </div>
                      <Input
                        aria-label={t("topicSettings.note", { folder: label })}
                        placeholder={t("topicSettings.notePlaceholder")}
                        value={row.note ?? ""}
                        maxLength={200}
                        onChange={(event) => {
                          const note = event.target.value;
                          setFolders((current) =>
                            current.map((other, at) => (at === index ? { ...other, note } : other)),
                          );
                        }}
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
                t={t}
                projectCatalog={locations.query.data?.projects ?? null}
                projectsLoading={locations.query.isPending}
                projectsError={
                  locations.query.error && !locations.query.data
                    ? t("project.errors.loadFailed")
                    : null
                }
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
                    home: picked.home,
                  })
                }
              />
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
