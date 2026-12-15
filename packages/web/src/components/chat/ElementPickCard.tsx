import { ChevronRight, SquareMousePointer } from "lucide-react";
import { Fragment, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChatImage } from "@/components/chat/ChatImage";
import type { UploadLink } from "@/lib/asset-links";
import {
  pickField,
  pickSource,
  pickWords,
  shownPickFields,
  type ElementPick,
} from "@/lib/element-pick";
import { cn } from "@/lib/utils";

/**
 * An element picked on the sender's screen, from an ```element_pick fence, as
 * one card: its picture, when the message carries one, then what was picked
 * and where. A tap on the picture opens the viewer, and a tap on the line
 * under it opens the fields. The values come from another app, so they show
 * as plain text, links included.
 *
 * Pass `open` and `onOpenChange` to keep the fields' state outside the card.
 */
export function ElementPickCard({
  pick,
  picture,
  open: openProp,
  onOpenChange,
}: {
  pick: ElementPick;
  picture?: UploadLink;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const detailsId = useId();
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = onOpenChange ?? setOpenState;
  const area = pickField(pick, "area");
  const title =
    pickWords(pick) ??
    (area ? t("elementPick.area", { size: area.replace("x", " × ") }) : null) ??
    pickField(pick, "element") ??
    pickField(pick, "app");
  const source = pickSource(pick);
  return (
    <div
      data-element-pick
      className="w-80 min-w-0 max-w-full overflow-hidden rounded-16 border border-border bg-surface text-surface-foreground"
    >
      {picture ? (
        <ChatImage
          src={picture.url}
          alt={picture.label}
          wrapperClassName="my-0 w-full border-b border-border"
          className="max-h-80 w-full rounded-none object-cover object-top"
        />
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 flex-col px-3 py-2 text-left outline-1 -outline-offset-1 outline-transparent hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50"
      >
        <span className="w-full truncate text-section">{title}</span>
        {source ? (
          <span className="flex w-full min-w-0 items-center gap-1 text-aux text-surface-muted-foreground">
            <SquareMousePointer className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{source}</span>
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none",
                open && "rotate-90",
              )}
              aria-hidden="true"
            />
          </span>
        ) : null}
      </button>
      <dl
        id={detailsId}
        hidden={!open}
        className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 px-3 pt-1 pb-3 text-aux"
      >
        {shownPickFields(pick).map(({ key, value }) => (
          <Fragment key={key}>
            <dt className="text-surface-muted-foreground">{t(`elementPick.fields.${key}`)}</dt>
            <dd className="m-0 min-w-0 whitespace-pre-wrap break-words">{value}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}
