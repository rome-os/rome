import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Laptop, Plus } from "lucide-react";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { ComposerChip } from "@/components/chat/composer/ComposerChip";
import { ProjectSelector } from "@/components/project-selector";
import { Button } from "@/components/ui/button";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { useProjectCreator } from "@/hooks/use-project-creator";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { deviceFolderName } from "@/lib/device-folder";

function sameFolder(a: WorkingFolder, b: WorkingFolder): boolean {
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.path === b.path;
  }
  return a.deviceId === b.deviceId && a.path === b.path;
}

interface DraftWorkingFoldersProps {
  folders: WorkingFolder[];
  onChange: (folders: WorkingFolder[]) => void;
  /** While the first send starts the chat with these folders, they cannot change. */
  disabled?: boolean;
}

/**
 * A new topic chat's working folders, picked on its blank page before the
 * first message, which starts the chat with them
 * (docs/domains/chats.md#working-folder). Once the chat exists, its Settings
 * dialog changes them. With no project but the default one and no device,
 * there is nothing to pick, so it shows nothing.
 */
export function DraftWorkingFolders({
  folders,
  onChange,
  disabled = false,
}: DraftWorkingFoldersProps) {
  const { t } = useTranslation("chat");
  const locations = useChatLocations(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const creator = useProjectCreator({
    menuOpen: pickerOpen,
    onCreated: (project) => {
      const folder: WorkingFolder = { kind: "project", path: project.name };
      if (!folders.some((other) => sameFolder(other, folder))) onChange([...folders, folder]);
      setPickerOpen(false);
      setSearch("");
    },
  });
  const data = locations.query.data;
  const projects = data?.projects.projects ?? [];
  const hasPlaces =
    projects.some((project) => project.name !== DEFAULT_PROJECT_NAME) ||
    (data?.devices?.length ?? 0) > 0;
  if (!hasPlaces && folders.length === 0) return null;

  const add = (folder: WorkingFolder) => {
    if (!folders.some((other) => sameFolder(other, folder))) onChange([...folders, folder]);
    setPickerOpen(false);
    setSearch("");
  };
  const nameOf = (folder: WorkingFolder) =>
    folder.kind === "project"
      ? (projects.find((project) => project.name === folder.path)?.displayName ??
        getProjectDisplayName(folder.path))
      : deviceFolderName(folder.path);

  return (
    <div
      role="group"
      aria-label={t("concierge.draftFolders")}
      data-draft-working-folders
      className="flex flex-wrap items-center gap-2"
    >
      {folders.map((folder, index) => {
        const name = nameOf(folder);
        return (
          <ComposerChip
            key={
              folder.kind === "project" ? `p:${folder.path}` : `d:${folder.deviceId}:${folder.path}`
            }
            // The device rides along as a tag, so the row has room for the whole name.
            className="max-w-full text-muted-foreground transition-colors hover:text-foreground"
            icon={<Folder className="size-3.5 shrink-0" aria-hidden />}
            title={folder.path}
            removeLabel={t("topicSettings.remove", {
              folder:
                folder.kind === "device"
                  ? t("topicSettings.onDevice", { folder: name, device: folder.deviceName })
                  : name,
            })}
            removeOnHover
            onRemove={
              disabled ? undefined : () => onChange(folders.filter((_, at) => at !== index))
            }
          >
            {folder.kind === "device" ? (
              // One flex line: the tag centers on the name, and a long name
              // truncates before the tag does.
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate">{name}</span>
                <span
                  data-device-tag
                  className="inline-flex shrink-0 items-center gap-1 rounded-4 bg-muted px-1 leading-4 text-subtle-foreground"
                >
                  <Laptop className="size-3" aria-hidden />
                  {folder.deviceName}
                </span>
              </span>
            ) : (
              name
            )}
          </ComposerChip>
        );
      })}
      <div className="relative">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          // The chip's height and radius, and a dashed edge so it still reads
          // as a button when no folder sits beside it.
          className="rounded-8 border border-dashed border-border px-2 text-badge text-subtle-foreground hover:text-muted-foreground"
          disabled={disabled}
          onClick={() => {
            setPickerOpen((open) => !open);
            setSearch("");
          }}
        >
          <Plus aria-hidden />
          {t("concierge.addWorkingFolder")}
        </Button>
        <ProjectSelector
          hideTrigger
          t={t}
          projectCatalog={data?.projects ?? null}
          projectsLoading={locations.query.isPending}
          projectsError={
            creator.error ??
            (locations.query.error && !data ? t("project.errors.loadFailed") : null)
          }
          {...creator.selectorProps}
          devices={data?.devices ?? null}
          draftProjectName={DEFAULT_PROJECT_NAME}
          draftProjectLabel={DEFAULT_PROJECT_NAME}
          defaultProjectName={DEFAULT_PROJECT_NAME}
          menuOpen={pickerOpen}
          searchQuery={search}
          setSearchQuery={setSearch}
          onToggleMenu={() => {
            setPickerOpen((open) => !open);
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
    </div>
  );
}
