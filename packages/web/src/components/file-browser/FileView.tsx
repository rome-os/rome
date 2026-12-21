import { type ReactNode, useEffect, useMemo } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Copy, Download, History, Pencil } from "lucide-react";
import { describeFile } from "@rome/api-types/file-kinds";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { MonacoFileEditor } from "@/components/monaco-file-editor";
import type { FileAction } from "@/components/file-actions";
import { FileDetailHeader } from "@/components/file-detail";
import { FilePreview } from "@/components/file-preview";
import { ImageSteps } from "@/components/image-steps";
import { type CodeEditor, EditorAskRome, quotedFileOf } from "@/components/file-ask-rome";
import { useFileBrowserStore, useFileBrowserStoreApi } from "./store/context";
import { findDirectoryTreeNode } from "./store/utils";
import { getTextPreviewKind } from "@/lib/file-preview";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * What a host adds to the open file's ⋯ menu, before History: a hook, called
 * with the file's logical path on every render of the header, so a host keeps
 * passing the same one. `element` renders beside the header, such as a
 * dialog the entries open; `onOpen` is told when the menu opens.
 */
export type HostFileActions = (path: string | null) => {
  actions: FileAction[];
  element?: ReactNode;
  onOpen?: () => void;
};

const noHostActions: HostFileActions = () => ({ actions: [] });

/** What the open file's header holds besides its name. */
export interface FileViewHeaderParts {
  /** Save, how it saved, and Done, while the file is edited; null otherwise. */
  controls: ReactNode;
  /** Its ⋯ menu: Edit where it can be edited, Copy path, Download, History. */
  actions: FileAction[];
}

/**
 * The parts of the open file's header. A text file with a preview, such as
 * Markdown, is edited after Edit and until Done; other editable text shows
 * only its editor, so it is always edited. `singleFile` is a host that
 * already offers the download and its own way out of editing, and the save
 * state then shows at any width.
 */
export function useFileViewHeaderParts(
  singleFile: boolean,
  hostActions: FileAction[] = [],
): FileViewHeaderParts {
  const { t } = useTranslation("files");
  const store = useFileBrowserStoreApi();
  const selectedPath = useFileBrowserStore((s) => s.selection.selectedPath);
  const selectedFile = useFileBrowserStore((s) => s.file.selectedFile);
  const textViewMode = useFileBrowserStore((s) => s.file.textViewMode);
  const showHistory = useFileBrowserStore((s) => s.ui.showHistory);
  const saving = useFileBrowserStore((s) => s.file.saving);
  const autoSaveState = useFileBrowserStore((s) => s.file.autoSaveState);
  const content = useFileBrowserStore((s) => s.file.content);
  const lastDiskContent = useFileBrowserStore((s) => s.file.lastDiskContent);
  const committedContent = useFileBrowserStore((s) => s.file.committedContent);

  const editable = selectedFile?.editable === true;
  const textPreviewKind =
    selectedFile?.kind === "text"
      ? getTextPreviewKind(selectedFile.path, selectedFile.mimeType)
      : null;
  const editing =
    editable &&
    (textPreviewKind === null ? selectedFile?.kind === "text" : textViewMode === "edit");

  const hasChanges = editable ? content !== committedContent : false;
  const hasUnflushedDiskWrites = editable ? content !== lastDiskContent : false;
  const hasUnresolvedEdits = hasChanges || hasUnflushedDiskWrites;

  const autoSavePolicy =
    editable && selectedFile ? store.getState().file.resolveAutoSavePolicy(selectedFile) : null;
  const autoSaveStatusLabel = autoSavePolicy
    ? autoSaveState === "pending"
      ? t("status.autoSavePending")
      : autoSaveState === "saving"
        ? t("status.autoSaving")
        : autoSaveState === "saved"
          ? t("status.autoSaved")
          : autoSaveState === "error"
            ? t("status.autoSaveFailed")
            : null
    : null;

  const controls = editing ? (
    <>
      {autoSaveStatusLabel ? (
        <span
          className={`text-aux ${singleFile ? "" : "hidden @min-[1024px]/fb:inline"} ${
            autoSaveState === "error" ? "text-destructive" : "text-subtle-foreground"
          }`}
        >
          {autoSaveStatusLabel}
        </span>
      ) : null}
      <Button
        type="button"
        size="sm"
        onClick={() => void store.getState().file.saveFile()}
        disabled={saving || !hasUnresolvedEdits}
      >
        {saving ? t("status.saving") : t("status.save")}
      </Button>
      {textPreviewKind && !singleFile ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          // Done settles unsaved edits first, as leaving the file does, so the
          // preview and Download never show a buffer the disk does not hold.
          onClick={() =>
            void store
              .getState()
              .file.resolveUnsavedEditsBeforeLeaving()
              .then((settled) => {
                if (settled) store.getState().file.setTextViewMode("preview");
              })
          }
        >
          {t("view.done")}
        </Button>
      ) : null}
    </>
  ) : null;

  const actions: FileAction[] = [];
  if (editable && textPreviewKind && !editing) {
    actions.push({
      key: "edit",
      label: t("view.edit"),
      icon: <Pencil />,
      onSelect: () => store.getState().file.setTextViewMode("edit"),
    });
  }
  if (selectedPath && !singleFile) {
    // Copy path, then Download, as in an output's menu.
    actions.push(
      {
        key: "copy-path",
        label: t("contextMenu.copyPath"),
        icon: <Copy />,
        onSelect: () => void store.getState().ui.copyPath(selectedPath),
      },
      {
        key: "download",
        label: t("contextMenu.download"),
        icon: <Download />,
        onSelect: () => store.getState().ui.downloadPaths([selectedPath]),
      },
    );
  }
  // An entry that acts on the file as saved, such as Share, saves an edited
  // file first and runs only once it saved, so it never reads the disk's
  // older bytes while the editor shows newer ones.
  actions.push(
    ...hostActions.map((action): FileAction => {
      if (!action.needsSaved || !("onSelect" in action)) return action;
      return {
        ...action,
        onSelect: () =>
          void (async () => {
            const file = store.getState().file;
            await file._manualSaveInFlight;
            if (store.getState().file.content !== store.getState().file.lastDiskContent) {
              await store.getState().file.saveFile();
            }
            const after = store.getState().file;
            if (after.content === after.lastDiskContent) action.onSelect();
          })(),
      };
    }),
  );
  if (selectedPath) {
    actions.push({
      key: "history",
      label: showHistory ? t("view.hideHistory") : t("view.history"),
      icon: <History />,
      onSelect: () => {
        if (showHistory) store.getState().ui.setShowHistory(false);
        else void store.getState().ui.loadHistory();
      },
    });
  }
  return { controls, actions };
}

/**
 * The open file's header. `onMobileBack` is absent where there is no file list
 * to go back to. `singleFile` is a host that already names the file and offers
 * its download, so the header keeps only what acts on the file.
 */
export function FileViewHeader({
  onMobileBack,
  singleFile = false,
  useHostActions = noHostActions,
}: {
  onMobileBack?: () => void;
  singleFile?: boolean;
  useHostActions?: HostFileActions;
}) {
  const { t } = useTranslation("files");
  const selectedPath = useFileBrowserStore((s) => s.selection.selectedPath);
  const selectedFile = useFileBrowserStore((s) => s.file.selectedFile);
  const host = useHostActions(selectedPath);
  const { controls, actions } = useFileViewHeaderParts(singleFile, host.actions);
  const path = selectedPath ?? "";
  const lastSlash = path.lastIndexOf("/");
  const name = path.slice(lastSlash + 1) || path;
  const dirPath = lastSlash >= 0 ? path.slice(0, lastSlash) : "";
  const header = (
    <FileDetailHeader
      back={
        onMobileBack ? (
          <IconButton
            onClick={onMobileBack}
            label={t("header.backToFiles")}
            icon={<ArrowLeft aria-hidden />}
            className="text-muted-foreground hover:bg-surface-muted hover:text-foreground @min-[1024px]/fb:hidden"
          />
        ) : null
      }
      title={singleFile ? null : name}
      titleHint={path}
      subtitle={
        !singleFile && selectedFile ? (
          <span className="truncate">
            {[dirPath, selectedFile.mimeType, formatBytes(selectedFile.size)]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null
      }
      controls={controls}
      actions={actions}
      actionsLabel={t("contextMenu.actionsFor", { name })}
      onActionsOpen={host.onOpen}
    />
  );
  return host.element ? (
    <>
      {header}
      {host.element}
    </>
  ) : (
    header
  );
}

/** The header a host draws around the open file's own parts (`fileHeader`). */
export function FileViewHostHeader({
  render,
  singleFile,
}: {
  render: (parts: FileViewHeaderParts) => ReactNode;
  singleFile: boolean;
}) {
  return render(useFileViewHeaderParts(singleFile));
}

export function FileViewBody() {
  const { t } = useTranslation("files");
  const store = useFileBrowserStoreApi();
  const selectedFile = useFileBrowserStore((s) => s.file.selectedFile);
  const selectedPath = useFileBrowserStore((s) => s.selection.selectedPath);
  const loadingFile = useFileBrowserStore((s) => s.file.loadingFile);
  const content = useFileBrowserStore((s) => s.file.content);
  const textViewMode = useFileBrowserStore((s) => s.file.textViewMode);
  const singleFile = useFileBrowserStore((s) => s.config.singleFile ?? false);
  const [editor, setEditor] = useState<CodeEditor | null>(null);
  // A project or memory file: text selected in it offers Ask Rome beside a chat.
  const quoted = quotedFileOf(selectedPath);

  if (loadingFile) {
    return (
      <div className="flex h-full items-center justify-center bg-surface">
        <p className="text-ui text-subtle-foreground">{t("view.loadingFile")}</p>
      </div>
    );
  }

  if (!selectedFile) {
    return (
      <div className="flex h-full items-center justify-center bg-surface p-6">
        <div className="max-w-md text-center">
          <h3 className="text-section text-foreground">{t("view.unsupportedTitle")}</h3>
          <p className="mt-2 text-ui text-muted-foreground">{t("view.unsupportedDescription")}</p>
        </div>
      </div>
    );
  }

  const preview = (
    <FilePreview
      file={{
        kind: selectedFile.kind,
        path: selectedFile.path,
        mimeType: selectedFile.mimeType,
        url: selectedFile.assetUrl,
        size: selectedFile.size,
      }}
      title={selectedPath ?? ""}
      text={content}
      textView={textViewMode === "preview" ? "preview" : "source"}
      runPages
      quoted={quoted}
      source={
        selectedPath ? (
          <div className="h-full w-full bg-surface">
            {quoted ? <EditorAskRome file={quoted} editor={editor} /> : null}
            <MonacoFileEditor
              path={selectedPath}
              // A single-file browser can sit beside the full browser on the same
              // file, so it keeps its own editor model: closing it must not
              // dispose the model the other editor still shows.
              modelPath={singleFile ? `single-file/${selectedPath}` : undefined}
              value={content}
              onChange={(next) => store.getState().file.setContent(next)}
              onBlur={() => void store.getState().file.flushAutoSave()}
              readOnly={!selectedFile.editable}
              onEditor={setEditor}
            />
          </div>
        ) : null
      }
    />
  );

  if (selectedFile.kind !== "image" || singleFile) return preview;
  return <FolderImageSteps path={selectedFile.path}>{preview}</FolderImageSteps>;
}

/**
 * Steps an open picture to the one before or after it in its folder, in the
 * order the file list shows.
 */
function FolderImageSteps({ path, children }: { path: string; children: ReactNode }) {
  const store = useFileBrowserStoreApi();
  const logicalRootPath = useFileBrowserStore((s) => s.config.logicalRootPath);
  const folder = path.slice(0, Math.max(path.lastIndexOf("/"), 0));
  const siblings = useFileBrowserStore((s) =>
    folder === logicalRootPath
      ? s.tree.nodes
      : findDirectoryTreeNode(s.tree.nodes, folder)?.children,
  );
  const images = useMemo(
    () =>
      (siblings ?? [])
        .filter((node) => node.type === "file" && describeFile(node.path).kind === "image")
        .map((node) => node.path),
    [siblings],
  );

  // A picture opened straight from a link may sit deeper than the tree has
  // loaded, so load every folder down to it; a loaded one answers from cache.
  useEffect(() => {
    if (siblings || !folder) return;
    void store
      .getState()
      .tree.refreshAncestors(path)
      .catch(() => {});
  }, [folder, path, siblings, store]);

  return (
    <ImageSteps
      index={images.indexOf(path)}
      count={images.length}
      onStep={(index) => {
        const next = images[index];
        if (next) void store.getState().selection.guardedSelectFile(next);
      }}
      scope="[data-file-browser]"
    >
      {children}
    </ImageSteps>
  );
}
