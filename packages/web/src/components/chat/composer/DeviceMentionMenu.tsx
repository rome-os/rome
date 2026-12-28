import { ago, DeviceIcon } from "@rome-os/node-ui";
import { type RefObject, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { CHAT_POPOVER_FIT } from "@/components/chat/chat-overlay";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { useDeviceMention } from "./use-device-mention";

/** The devices an `@` in the message field offers, above the field, which keeps the focus. */
export function DeviceMentionMenu({
  mention,
  textareaRef,
}: {
  mention: ReturnType<typeof useDeviceMention>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t, i18n } = useTranslation("chat");
  const { open, devices, index, setHighlighted, thisDeviceId, close, accept } = mention;
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.children[index]?.scrollIntoView?.({ block: "nearest" });
  }, [index]);
  return (
    <Popover open={open} onOpenChange={(next) => !next && close()}>
      <PopoverAnchor virtualRef={textareaRef as RefObject<HTMLTextAreaElement>} />
      <PopoverContent
        align="start"
        side="top"
        sideOffset={16}
        collisionPadding={CHAT_POPOVER_FIT.collisionPadding}
        className={cn("w-80 gap-0 p-1", CHAT_POPOVER_FIT.className)}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div
          ref={listRef}
          role="listbox"
          aria-label={t("deviceMention.menuLabel")}
          className="max-h-72 overflow-y-auto"
        >
          {devices.map((device, at) => {
            const note =
              device.id.toLowerCase() === thisDeviceId?.toLowerCase()
                ? t("deviceMention.thisDevice")
                : device.status !== "connected" && device.lastSeenAt
                  ? ago(device.lastSeenAt, i18n.language)
                  : null;
            return (
              <div
                key={device.id}
                role="option"
                aria-selected={at === index}
                // Not on enter: the menu can open under a resting pointer.
                onMouseMove={() => setHighlighted(at)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  accept(device);
                }}
                className={cn(
                  "flex select-none items-center gap-3 rounded-8 px-2 py-1 text-ui",
                  at === index && "bg-accent text-accent-foreground",
                )}
              >
                <DeviceIcon
                  platform={device.platform}
                  status={device.status}
                  className="size-7 rounded-6"
                />
                <span className="min-w-0 flex-1 truncate">{device.name}</span>
                {note && <span className="shrink-0 text-aux text-muted-foreground">{note}</span>}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
