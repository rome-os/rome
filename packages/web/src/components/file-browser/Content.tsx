import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useFileBrowserStore, useFileBrowserStoreApi } from "./store/context";
import { SearchResults } from "./SearchResults";
import { FileDetail } from "@/components/file-detail";
import {
  FileViewBody,
  FileViewHeader,
  type FileViewHeaderParts,
  type HostFileActions,
  FileViewHostHeader,
} from "./FileView";
import { HistoryPanel, HistoryMobileSheet } from "./HistoryPanel";

interface ContentProps {
  folderPanel?: (props: { path: string }) => ReactNode;
  /** Always shown, with no way back to a file list that is not there. */
  singleFile?: boolean;
  /** The file's header as the host draws it, with the file's own parts. */
  fileHeader?: (parts: FileViewHeaderParts) => ReactNode;
  /** What the host adds to the file's own header's ⋯ menu. */
  useHostActions?: HostFileActions;
}

export function Content({
  folderPanel,
  singleFile = false,
  fileHeader,
  useHostActions,
}: ContentProps) {
  const { t } = useTranslation("files");
  const store = useFileBrowserStoreApi();
  const selectedPath = useFileBrowserStore((s) => s.selection.selectedPath);
  const selectedFolderPath = useFileBrowserStore((s) => s.selection.selectedFolderPath);
  const showSearch = useFileBrowserStore((s) => s.ui.showSearch);
  const showHistory = useFileBrowserStore((s) => s.ui.showHistory);

  const hasFolderPanel = Boolean(folderPanel && selectedFolderPath);
  const hasContentPanel = Boolean(selectedPath || showSearch || hasFolderPanel);

  // When compact (panel below the two-pane breakpoint), the navigator
  // (FilesPane) and Content are siblings; Content overlays the panel when active
  // and the back icon clears whichever state opened it, returning the user to
  // the navigator. At the wider two-pane width Content is always visible. The
  // `@min-[…]/fb:` breakpoint keys off the panel's own width (see Shell), not
  // the viewport — so an embedded narrow panel hides the empty Content instead
  // of leaving a dead "select a file" pane next to the navigator.
  const handleMobileBack = () => {
    const state = store.getState();
    if (state.ui.showSearch) {
      state.ui.setShowSearch(false);
      return;
    }
    void state.selection.guardedSelectFolder(null);
  };

  return (
    <section
      className={`${
        hasContentPanel || singleFile ? "flex" : "hidden @min-[1024px]/fb:flex"
      } flex-1 flex-col overflow-hidden`}
    >
      {showSearch ? (
        <SearchResults onMobileBack={handleMobileBack} />
      ) : selectedPath ? (
        <FileDetail
          header={
            fileHeader ? (
              <FileViewHostHeader render={fileHeader} singleFile={singleFile} />
            ) : (
              <FileViewHeader
                onMobileBack={singleFile ? undefined : handleMobileBack}
                singleFile={singleFile}
                useHostActions={useHostActions}
              />
            )
          }
        >
          <div className="flex h-full overflow-hidden">
            <div className="flex-1 overflow-hidden">
              <FileViewBody />
            </div>
            {showHistory && <HistoryPanel />}
          </div>
        </FileDetail>
      ) : fileHeader ? (
        // The host's header stays while the file it chose loads.
        <FileDetail header={fileHeader({ controls: null, actions: [] })}>{null}</FileDetail>
      ) : hasFolderPanel && selectedFolderPath ? (
        folderPanel!({ path: selectedFolderPath })
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <p className="text-ui text-subtle-foreground">{t("view.selectAFile")}</p>
        </div>
      )}
    </section>
  );
}

export { HistoryMobileSheet };
