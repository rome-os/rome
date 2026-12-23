import { type Ref, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Folder, Laptop, Plus, X } from "lucide-react";
import type {
  ConciergeChatSettings,
  WorkingFolder,
  WorkingFolderInput,
} from "@rome/api-types/concierge";
import { ProjectSelector } from "@/components/project-selector";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { nothingToPick, useProjectCreator } from "@/hooks/use-project-creator";
import type { ChatApiError } from "@/lib/chat-api";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { deviceFolderName } from "@/lib/device-folder";
import { cn } from "@/lib/utils";

function sameFolder(a: WorkingFolder, b: WorkingFolder): boolean {
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.path === b.path;
  }
  return a.deviceId === b.deviceId && a.path === b.path;
}

/** `folder` as the settings API takes it. */
export function folderInput(folder: WorkingFolder): WorkingFolderInput {
  return folder.kind === "project"
    ? { kind: "project", path: folder.path }
    : { kind: "device", deviceId: folder.deviceId, path: folder.path };
}

/** Whether a 409 says the settings changed since they were read, not that the chat is archived. */
export function isSettingsConflict(failure: ChatApiError): boolean {
  const payload = failure.payload as { code?: unknown } | null | undefined;
  return payload?.code === "conflict";
}

/**
 * A Concierge chat's working folders, with a button that adds one from the
 * folder picker (docs/domains/chats.md#working-folder). `onChange` gets the
 * whole next list. The caller saves it.
 */
export function WorkingFoldersField({
  ref,
  active,
  folders,
  loading,
  disabled,
  canEdit,
  onChange,
  singleColumn = false,
}: {
  /** The Add folder button. */
  ref?: Ref<HTMLButtonElement>;
  /** Whether the field is on screen: the places to pick are read only then. */
  active: boolean;
  folders: WorkingFolder[];
  loading: boolean;
  disabled: boolean;
  canEdit: boolean;
  onChange: (next: WorkingFolder[]) => void;
  /** One folder a row at any screen width, for a narrow host. */
  singleColumn?: boolean;
}) {
  const { t } = useTranslation("chat");
  const headingId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const locations = useChatLocations(active);
  const creator = useProjectCreator({
    menuOpen: pickerOpen,
    onCreated: (project) => add({ kind: "project", path: project.name }),
    startOnForm: nothingToPick(locations.query.data),
  });
  useEffect(() => {
    if (active) setPickerOpen(false);
  }, [active]);

  const projectLabel = (path: string) => {
    const project = locations.query.data?.projects.projects.find(
      (candidate) => candidate.name === path,
    );
    return project?.displayName ?? getProjectDisplayName(path);
  };
  // The whole place, as a cell's tooltip shows it: a project's folder on
  // Rome, or the folder's path and its device.
  const pathOf = (row: WorkingFolder) =>
    row.kind === "project"
      ? (locations.query.data?.projects.projects.find((candidate) => candidate.name === row.path)
          ?.path ?? row.path)
      : t("chatSettings.pathOnDevice", { path: row.path, device: row.deviceName });
  // A cell names a folder as briefly as a project: its last segment and device.
  const labelOf = (row: WorkingFolder) =>
    row.kind === "project"
      ? projectLabel(row.path)
      : t("chatSettings.onDevice", {
          folder: deviceFolderName(row.path),
          device: row.deviceName,
        });

  // A new project is added once it is made, by when the list may have changed.
  const latest = useRef(folders);
  latest.current = folders;
  const add = (row: WorkingFolder) => {
    if (!latest.current.some((other) => sameFolder(other, row))) {
      onChange([...latest.current, row]);
    }
    setPickerOpen(false);
    setSearch("");
  };

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId} className="text-ui font-medium text-foreground">
        {t("chatSettings.folders")}
      </h3>
      {loading ? (
        <Skeleton className="h-[var(--control-h-md)] w-full" />
      ) : folders.length === 0 ? (
        <p className="text-ui text-subtle-foreground">{t("chatSettings.noFolders")}</p>
      ) : (
        // Two folders a row, one on a phone; a long name ends in an
        // ellipsis, and its title holds the whole path.
        <ul
          className={cn("grid grid-cols-1 gap-2", !singleColumn && "sm:grid-cols-2")}
          data-working-folders
        >
          {folders.map((row, index) => {
            const label = labelOf(row);
            return (
              <li
                key={row.kind === "project" ? `p:${row.path}` : `d:${row.deviceId}:${row.path}`}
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
                    onClick={() => onChange(folders.filter((_, at) => at !== index))}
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
            ref={ref}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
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
            (locations.query.error && !locations.query.data ? t("project.errors.loadFailed") : null)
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
  );
}

/**
 * A Concierge chat's memory file, read only, with a link to the Memory page,
 * which edits it (docs/domains/chats.md#chat-memory).
 */
export function ChatMemoryField({
  memory,
  loading,
  loaded,
  onOpen,
  className,
}: {
  memory: ConciergeChatSettings["memory"];
  loading: boolean;
  /** Whether the settings were read, so that no memory means none is saved. */
  loaded: boolean;
  /** The link to the Memory page was followed. */
  onOpen: () => void;
  /** On the box the memory scrolls in. */
  className?: string;
}) {
  const { t } = useTranslation("chat");
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h3 id={headingId} className="text-ui font-medium text-foreground">
          {t("chatSettings.memory")}
        </h3>
        {memory?.content ? (
          <Link
            to={`/${memory.path}`}
            onClick={onOpen}
            className="text-aux text-primary-text hover:underline"
          >
            {t("chatSettings.openMemory")}
          </Link>
        ) : null}
      </div>
      {loading ? (
        <Skeleton className="h-[var(--control-h-md)] w-full" />
      ) : memory?.content ? (
        <div
          // The keyboard scrolls it.
          tabIndex={0}
          role="region"
          aria-labelledby={headingId}
          className={cn(
            "max-h-64 overflow-y-auto rounded-8 border border-border px-3 py-2 text-ui break-words whitespace-pre-wrap text-foreground",
            className,
          )}
          data-chat-memory
        >
          {memory.content}
        </div>
      ) : loaded ? (
        <p className="text-ui text-subtle-foreground">{t("chatSettings.noMemory")}</p>
      ) : null}
    </section>
  );
}
