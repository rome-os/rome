import { useTranslation } from "react-i18next";
import { type PaneResizeOptions, usePaneResize } from "@/hooks/use-pane-resize";

/**
 * The chat list's right edge, docked or peeked. It holds the drag itself, so a
 * list that closes in the middle of one leaves no drag behind to hold the next
 * peek open.
 */
export function ChatListEdge({ resize }: { resize: PaneResizeOptions }) {
  const { t } = useTranslation("common");
  const { separatorProps } = usePaneResize(resize);
  return (
    <div
      {...separatorProps}
      aria-label={t("sidebar.resizeChatList")}
      data-chat-list-edge
      className="group absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none outline-none"
    >
      <div className="mx-auto h-full w-0.5 bg-transparent transition-colors group-hover:bg-border-strong group-focus-visible:bg-ring/50 group-data-[resizing]:bg-border-strong" />
    </div>
  );
}
