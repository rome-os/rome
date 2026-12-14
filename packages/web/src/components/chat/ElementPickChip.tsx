import { ChevronRight, SquareMousePointer } from "lucide-react";
import { Fragment, useId } from "react";
import { useTranslation } from "react-i18next";
import type { ElementPick } from "@/lib/element-pick";
import { cn } from "@/lib/utils";

/**
 * An element picked on the sender's screen, from an ```element_pick fence: a
 * chip naming the app and the element, which opens the fields below it. The
 * values come from another app, so they show as plain text, links included.
 */
export function ElementPickChip({
  pick,
  open,
  onOpenChange,
}: {
  pick: ElementPick;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const detailsId = useId();
  const field = (key: string) => pick.find((entry) => entry.key === key)?.value;
  const area = field("area");
  const named = [field("app"), field("element"), field("label")];
  // A dragged area has no element: its size names it.
  if (!field("element") && !field("label") && area) {
    named.push(t("elementPick.area", { size: area }));
  }
  const name = named.filter(Boolean).join(" · ");
  return (
    <div data-element-pick className="min-w-0 max-w-full">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => onOpenChange(!open)}
        className="inline-flex max-w-full items-center gap-2 rounded-8 border border-border bg-muted px-2 py-1 align-middle text-ui text-foreground outline-1 outline-offset-0 outline-transparent hover:border-border-strong focus-visible:outline-solid focus-visible:outline-ring/50"
      >
        <SquareMousePointer className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 truncate">{name}</span>
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-90",
          )}
          aria-hidden="true"
        />
      </button>
      <dl
        id={detailsId}
        hidden={!open}
        className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui"
      >
        {pick.map(({ key, value }) => (
          <Fragment key={key}>
            <dt className="text-muted-foreground">{t(`elementPick.fields.${key}`)}</dt>
            <dd className="m-0 min-w-0 whitespace-pre-wrap break-words text-foreground">{value}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}
