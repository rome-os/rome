import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Folder, Laptop } from "lucide-react";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { ProjectSelector } from "@/components/project-selector";
import { Button } from "@/components/ui/button";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { folderKey, type ChatFoldersControl } from "@/hooks/use-chat-folders";
import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { deviceFolderName } from "@/lib/device-folder";

/** How many folder names the line shows before it counts the rest. */
const NAMED = 2;

interface ChatFoldersProps {
  control: ChatFoldersControl;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * A Concierge chat's working folders on the composer's top edge: one quiet
 * line naming them, which opens the folder picker with them checked at the
 * top (docs/domains/chats.md#working-folder). With none the line is gone, and
 * the composer's + opens the same picker. The picker anchors to the nearest
 * positioned box, so it opens above the line and the composer alike.
 */
export function ChatFolders({ control, open, onOpenChange }: ChatFoldersProps) {
  const { t } = useTranslation("chat");
  const { folders, add, remove, disabled = false } = control;
  const locations = useChatLocations(open);
  const [search, setSearch] = useState("");
  const data = locations.query.data;
  const labelOf = (folder: WorkingFolder) =>
    folder.kind === "project"
      ? (data?.projects.projects.find((project) => project.name === folder.path)?.displayName ??
        getProjectDisplayName(folder.path))
      : t("concierge.folderOnDevice", {
          folder: deviceFolderName(folder.path),
          device: folder.deviceName,
        });
  const close = () => {
    onOpenChange(false);
    setSearch("");
  };
  const names = folders.slice(0, NAMED).map(labelOf).join(", ");
  const rest = folders.length - NAMED;

  return (
    <>
      {folders.length > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={disabled}
          aria-label={t("concierge.chatFolders", { folders: folders.map(labelOf).join(", ") })}
          title={folders.map((folder) => folder.path).join("\n")}
          onClick={() => {
            onOpenChange(!open);
            setSearch("");
          }}
          className="mb-1.5 ml-2 flex w-fit max-w-[70%] text-muted-foreground"
          data-chat-folders
        >
          {folders[0]?.kind === "device" ? <Laptop aria-hidden /> : <Folder aria-hidden />}
          <span className="truncate">{names}</span>
          {rest > 0 ? <span className="shrink-0 text-subtle-foreground">+{rest}</span> : null}
        </Button>
      ) : null}
      <ProjectSelector
        hideTrigger
        disabled={disabled}
        t={t}
        projectCatalog={data?.projects ?? null}
        projectsLoading={locations.query.isPending}
        projectsError={locations.query.error && !data ? t("project.errors.loadFailed") : null}
        devices={data?.devices ?? null}
        draftProjectName={DEFAULT_PROJECT_NAME}
        draftProjectLabel={DEFAULT_PROJECT_NAME}
        defaultProjectName={DEFAULT_PROJECT_NAME}
        menuOpen={open}
        searchQuery={search}
        setSearchQuery={setSearch}
        onToggleMenu={() => {
          onOpenChange(!open);
          setSearch("");
        }}
        chosen={folders.map((folder) => ({
          key: folderKey(folder),
          label: labelOf(folder),
          title: folder.path,
          onDevice: folder.kind === "device",
        }))}
        onUnchoose={(key) => {
          const folder = folders.find((candidate) => folderKey(candidate) === key);
          if (folder) remove(folder);
        }}
        onPickProject={(picked) => {
          // The default project is "no folder": nothing to add.
          if (picked !== DEFAULT_PROJECT_NAME) add({ kind: "project", path: picked });
          close();
        }}
        onPickDeviceFolder={(picked) => {
          add({
            kind: "device",
            deviceId: picked.deviceId,
            deviceName: picked.deviceName,
            platform: null,
            path: picked.path,
          });
          close();
        }}
      />
    </>
  );
}
