import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ChevronLeft, ChevronRight, Download } from "lucide-react";
import { describeFile } from "@rome/api-types/file-kinds";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { MonacoFileEditor } from "@/components/monaco-file-editor";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { FilePreview } from "@/components/file-preview";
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
 * `onMobileBack` is absent where there is no file list to go back to.
 * `singleFile` is a host that already names the file and offers its download,
 * so the header keeps only what acts on the file, and says how it saved at any
 * width.
 */
export function FileViewHeader({
  onMobileBack,
  singleFile = false,
}: {
  onMobileBack?: () => void;
  singleFile?: boolean;
}) {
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

  const textPreviewKind =
    selectedFile?.kind === "text"
      ? getTextPreviewKind(selectedFile.path, selectedFile.mimeType)
      : null;

  const hasChanges = selectedFile?.editable ? content !== committedContent : false;
  const hasUnflushedDiskWrites = selectedFile?.editable ? content !== lastDiskContent : false;
  const hasUnresolvedEdits = hasChanges || hasUnflushedDiskWrites;

  const autoSavePolicy = selectedFile?.editable
    ? store.getState().file.resolveAutoSavePolicy(selectedFile)
    : null;
  const autoSaveStatusLabel =
    autoSavePolicy && selectedFile?.editable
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

  return (
    <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2 md:gap-3 md:px-6">
      {onMobileBack && (
        <IconButton
          onClick={onMobileBack}
          label={t("header.backToFiles")}
          icon={<ArrowLeft aria-hidden />}
          className="text-muted-foreground hover:bg-surface-muted hover:text-foreground @min-[1024px]/fb:hidden"
        />
      )}
      <div className="min-w-0 flex-1">
        {singleFile
          ? null
          : (() => {
              const path = selectedPath ?? "";
              const lastSlash = path.lastIndexOf("/");
              const fileName = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
              const dirPath = lastSlash >= 0 ? path.slice(0, lastSlash) : "";
              return (
                <>
                  <div className="truncate font-mono text-ui text-foreground">
                    {fileName || path}
                  </div>
                  {selectedFile && (
                    <div className="mt-1 truncate font-mono text-aux text-muted-foreground">
                      {dirPath && (
                        <>
                          <span>{dirPath}</span>
                          <span className="mx-2 text-subtle-foreground">·</span>
                        </>
                      )}
                      <span>{selectedFile.mimeType}</span>
                      <span className="mx-2 text-subtle-foreground">·</span>
                      <span>{formatBytes(selectedFile.size)}</span>
                    </div>
                  )}
                </>
              );
            })()}
      </div>
      <div className="flex shrink-0 items-center gap-2 md:gap-2">
        {textPreviewKind && selectedFile?.editable && (
          <>
            <SegmentedControl
              size="sm"
              aria-label={t("view.modeLabel")}
              value={textViewMode}
              onValueChange={(next: string) =>
                store.getState().file.setTextViewMode(next as "preview" | "edit")
              }
              className="hidden @min-[1024px]/fb:inline-flex"
              options={[
                { value: "preview", label: t("view.preview") },
                { value: "edit", label: t("view.edit") },
              ]}
            />
            <button
              type="button"
              onClick={() => store.getState().file.toggleTextViewMode()}
              className="rounded-8 p-2 text-muted-foreground hover:bg-surface-muted hover:text-foreground @min-[1024px]/fb:hidden"
              aria-label={
                textViewMode === "edit" ? t("view.showPreview") : t("view.switchToEditor")
              }
            >
              {textViewMode === "edit" ? (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-5 w-5"
                  aria-hidden="true"
                >
                  <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              ) : (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-5 w-5"
                  aria-hidden="true"
                >
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
              )}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            if (showHistory) {
              store.getState().ui.setShowHistory(false);
              return;
            }
            void store.getState().ui.loadHistory();
          }}
          className={`hidden rounded-8 px-3 py-1 text-ui @min-[1024px]/fb:inline-flex ${
            showHistory
              ? "bg-info-bg text-info-fg"
              : "bg-surface-muted text-foreground hover:bg-border"
          }`}
        >
          {t("view.history")}
        </button>
        <button
          type="button"
          onClick={() => {
            if (showHistory) {
              store.getState().ui.setShowHistory(false);
              return;
            }
            void store.getState().ui.loadHistory();
          }}
          className={`rounded-8 p-2 @min-[1024px]/fb:hidden ${
            showHistory
              ? "bg-info-bg text-info-fg"
              : "text-muted-foreground hover:bg-surface-muted hover:text-foreground"
          }`}
          aria-label={showHistory ? t("view.hideHistory") : t("view.showHistory")}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-5 w-5"
            aria-hidden="true"
          >
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
            <path d="M3 3v5h5" />
            <path d="M12 7v5l3 2" />
          </svg>
        </button>
        {selectedFile?.editable ? (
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
              onClick={() => void store.getState().file.saveFile()}
              disabled={saving || !hasUnresolvedEdits}
            >
              {saving ? t("status.saving") : t("status.save")}
            </Button>
          </>
        ) : null}
        {singleFile ? null : (
          <button
            type="button"
            onClick={() => selectedPath && store.getState().ui.downloadPaths([selectedPath])}
            disabled={!selectedPath}
            title={t("contextMenu.download")}
            aria-label={t("contextMenu.download")}
            className="rounded-8 p-2 text-muted-foreground hover:bg-surface-muted hover:text-foreground disabled:opacity-50"
          >
            <Download className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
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
  return <ImageSteps path={selectedFile.path}>{preview}</ImageSteps>;
}

/**
 * Steps an open picture to the one before or after it in its folder, by the
 * arrow keys and by buttons a phone can tap, in the order the file list shows.
 * It stops at the first and the last picture, as the chat's picture viewer does.
 */
function ImageSteps({ path, children }: { path: string; children: ReactNode }) {
  const { t } = useTranslation("files");
  const store = useFileBrowserStoreApi();
  const frame = useRef<HTMLDivElement>(null);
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
  const index = images.indexOf(path);

  // A picture opened straight from a link may sit deeper than the tree has
  // loaded, so load every folder down to it; a loaded one answers from cache.
  useEffect(() => {
    if (siblings || !folder) return;
    void store
      .getState()
      .tree.refreshAncestors(path)
      .catch(() => {});
  }, [folder, path, siblings, store]);

  const go = (delta: number) => {
    const next = images[index + delta];
    if (index >= 0 && next) void store.getState().selection.guardedSelectFile(next);
  };

  const onKey = useRef<(event: KeyboardEvent) => void>(() => {});
  onKey.current = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
      return;
    // The browser may be one pane among others, so a key aimed at another
    // pane is left alone. One aimed inside the browser, at what holds it (the
    // page itself), or anywhere in a sheet around it steps the picture.
    const target = event.target;
    const browser = frame.current?.closest("[data-file-browser]");
    if (!(target instanceof Element && browser)) return;
    const sheet = browser.closest('[role="dialog"]');
    if (!target.contains(browser) && !browser.contains(target) && !sheet?.contains(target)) return;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    go(event.key === "ArrowLeft" ? -1 : 1);
  };
  const paging = images.length > 1 && index >= 0;
  useEffect(() => {
    if (!paging) return;
    const listener = (event: KeyboardEvent) => onKey.current(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [paging]);

  return (
    <div ref={frame} className="relative h-full">
      {children}
      {paging && (
        <>
          <IconButton
            label={t("view.previousImage")}
            icon={<ChevronLeft aria-hidden />}
            onClick={() => go(-1)}
            disabled={index === 0}
            className="absolute left-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
          <IconButton
            label={t("view.nextImage")}
            icon={<ChevronRight aria-hidden />}
            onClick={() => go(1)}
            disabled={index === images.length - 1}
            className="absolute right-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
        </>
      )}
    </div>
  );
}
