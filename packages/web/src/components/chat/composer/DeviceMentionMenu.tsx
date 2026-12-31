import { ago, DeviceIcon, type NodeDevice } from "@rome-os/node-ui";
import { X } from "lucide-react";
import { type RefObject, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { CHAT_POPOVER_FIT } from "@/components/chat/chat-overlay";
import { IconButton } from "@/components/ui/icon-button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Sheet, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import type { useDeviceMention } from "./use-device-mention";

type Mention = ReturnType<typeof useDeviceMention>;

/** The devices an `@` in the message field offers: over the chat on a phone, else above the field. */
export function DeviceMentionMenu({
  mention,
  textareaRef,
}: {
  mention: Mention;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  return mention.page ? (
    <DevicePage mention={mention} />
  ) : (
    <DeviceMenu mention={mention} textareaRef={textareaRef} />
  );
}

function DevicePage({
  mention: { open, devices, thisDeviceId, leave, accept },
}: {
  mention: Mention;
}) {
  const { t } = useTranslation("chat");
  const title = t("deviceMention.pageTitle");
  // The rows stay while the page slides away.
  const rows = useRef(devices);
  if (open) rows.current = devices;
  return (
    <Sheet open={open} onClose={leave} ariaLabel={title} widthClassName="w-full max-w-none">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 pt-safe">
        <SheetTitle className="flex-1 truncate text-title text-foreground">{title}</SheetTitle>
        <IconButton size="sm" label={t("deviceMention.cancel")} icon={<X />} onClick={leave} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1 pb-safe">
        {rows.current.map((device) => (
          <button
            key={device.id}
            type="button"
            onClick={() => accept(device)}
            className="flex min-h-14 w-full items-center gap-3 rounded-8 px-2 text-left text-ui active:bg-accent"
          >
            <DeviceRow device={device} thisDeviceId={thisDeviceId} />
          </button>
        ))}
      </div>
    </Sheet>
  );
}

function DeviceMenu({
  mention: { open, devices, index, setHighlighted, thisDeviceId, close, accept },
  textareaRef,
}: {
  mention: Mention;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useTranslation("chat");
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
          {devices.map((device, at) => (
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
              <DeviceRow device={device} thisDeviceId={thisDeviceId} iconClassName="size-7" />
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function DeviceRow({
  device,
  thisDeviceId,
  iconClassName,
}: {
  device: NodeDevice;
  thisDeviceId: string | null;
  iconClassName?: string;
}) {
  const { t, i18n } = useTranslation("chat");
  const note =
    device.id.toLowerCase() === thisDeviceId?.toLowerCase()
      ? t("deviceMention.thisDevice")
      : device.status !== "connected" && device.lastSeenAt
        ? ago(device.lastSeenAt, i18n.language)
        : null;
  return (
    <>
      <DeviceIcon platform={device.platform} status={device.status} className={iconClassName} />
      <span className="min-w-0 flex-1 truncate">{device.name}</span>
      {note && <span className="shrink-0 text-aux text-muted-foreground">{note}</span>}
    </>
  );
}
