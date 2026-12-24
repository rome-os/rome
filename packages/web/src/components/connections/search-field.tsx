import { useTranslation } from "react-i18next";
import { Search, X } from "lucide-react";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Marks a field where Escape empties what is typed before it leaves the page. */
const ESCAPE_CLEARS = "data-escape-clears";

/** Whether `event`, an Escape, is for the search field it was pressed in. */
export const isForSearch = (event: KeyboardEvent): boolean =>
  event.target instanceof HTMLInputElement &&
  event.target.hasAttribute(ESCAPE_CLEARS) &&
  event.target.value !== "";

/** Filters a list of connections, with a button that empties it. */
export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="relative min-w-0 flex-1">
      <Search
        className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground"
        aria-hidden
      />
      <Input
        type="text"
        {...{ [ESCAPE_CLEARS]: "" }}
        // A URL pasted here can hold a key, so the browser is asked not to
        // remember it.
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Escape clears, but not mid-IME-composition, where it cancels
          // the candidate buffer instead.
          if (event.key === "Escape" && !isImeCompositionEvent(event)) onChange("");
        }}
        placeholder={label}
        aria-label={label}
        className="pl-8 pr-8"
      />
      {value ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => onChange("")}
          aria-label={t("connections.search.clear")}
          title={t("connections.search.clear")}
          className="absolute inset-y-0 right-2 my-auto text-subtle-foreground hover:bg-surface-muted hover:text-foreground dark:hover:bg-surface-muted"
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}
