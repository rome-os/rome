import { type ReactElement, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, MoreHorizontal, X } from "lucide-react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { IconButton } from "@/components/ui/icon-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { DefaultModelProvider } from "@rome/api-types/chat";
import {
  COMMON_LARGE_MODEL_IDS,
  DEFAULT_LARGE_MODEL_SELECTION,
  runnableLargeModelOptions,
} from "@/lib/chat-constants";
import { autoRowLabel, modelOptionLabel } from "@/lib/model-options";

// A value no model id can collide with, so the "show all" row and the model
// rows never share a cmdk key.
const SHOW_ALL_VALUE = "__show_all__";

export interface ModelSelectorMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  /** Signed-in providers. Models of the others are not offered; null offers all. */
  signedIn?: Record<DefaultModelProvider, boolean> | null;
  /** The name of the model Auto runs, which its row shows. Null names the default provider instead. */
  autoModelName?: string | null;
  /**
   * `inline`: a borderless button, as in the composer. `field`: a full-width
   * bordered box, as a form's text field, its menu opening below it.
   */
  appearance?: "inline" | "field";
  /** A button to open the menu from instead of its own. */
  trigger?: ReactElement;
  /** Whether the menu has the search field. Without it the "show all" row still opens the whole list. */
  searchable?: boolean;
  /**
   * How many rows show before "show all", with no search: Auto, the chat's own
   * pick, the common models, then the rest of the list until it is full.
   * Without it only the common models and the chat's pick show.
   */
  rowsShown?: number;
}

/**
 * The chat model picker. The menu opened flat — one row per model, no grouping,
 * no search — and grew with every release, yet almost every open lands on the
 * same two or three rows (#180). So it is a combo box: a small curated set of
 * common models shows first, the rest fold behind a "show all" row, and typing
 * filters across the whole catalog. The currently selected model is always
 * shown even when it is not in the curated set, so a deliberately pinned older
 * model is never hidden.
 */
export function ModelSelectorMenu({
  open,
  onOpenChange,
  value,
  onChange,
  disabled,
  signedIn = null,
  autoModelName = null,
  appearance = "inline",
  trigger,
  searchable = true,
  rowsShown,
}: ModelSelectorMenuProps) {
  const { t } = useTranslation("chat");
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Resolve labels once so the trigger, the filter, and the rows all read the
  // exact same text — a single source for "what the model is called". Only
  // models a signed-in provider can run are offered, plus the chat's own pick.
  // "Auto" follows the default provider, so its row names the model that runs.
  const options = useMemo(
    () =>
      runnableLargeModelOptions(signedIn, value).map((option) => {
        const label = modelOptionLabel(option, t("modelSelector.options.auto"));
        return {
          ...option,
          label,
          rowLabel:
            option.id === DEFAULT_LARGE_MODEL_SELECTION ? autoRowLabel(t, autoModelName) : label,
        };
      }),
    [t, signedIn, value, autoModelName],
  );

  // `auto` is a value like any other, so the trigger always has something to
  // name. The label IS the state — nothing has to encode "non-default" on top.
  // Resolved from `options` (not raw LARGE_MODEL_OPTIONS) so the trigger renders
  // the same translated label as the rows, with no second lookup path.
  // "auto" belongs to no provider, so it is always among the options.
  const selected = options.find((option) => option.id === value) ?? {
    id: value,
    label: value,
    rowLabel: value,
  };

  const trimmedQuery = query.trim().toLowerCase();

  // Three view states share one list:
  //  - typing filters across every model — search already spans the catalog, so
  //    the "show all" row would be redundant and is withheld;
  //  - collapsed shows the curated common set plus whatever is selected (so a
  //    deliberately pinned model stays visible), with a trailing "show all" row;
  //  - expanded shows the full catalog in its declared order.
  const { rows, showAllRow } = useMemo(() => {
    if (trimmedQuery) {
      return {
        rows: options.filter(
          (option) =>
            option.rowLabel.toLowerCase().includes(trimmedQuery) ||
            option.id.toLowerCase().includes(trimmedQuery),
        ),
        showAllRow: false,
      };
    }
    if (showAll) {
      return { rows: options, showAllRow: false };
    }
    const isCommon = (option: (typeof options)[number]) =>
      COMMON_LARGE_MODEL_IDS.includes(option.id) || option.id === value;
    if (rowsShown === undefined) {
      const common = options.filter(isCommon);
      return { rows: common, showAllRow: common.length < options.length };
    }
    const rank = (option: (typeof options)[number]) =>
      option.id === DEFAULT_LARGE_MODEL_SELECTION
        ? 0
        : option.id === value
          ? 1
          : isCommon(option)
            ? 2
            : 3;
    const first = new Set(
      [...options]
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, rowsShown)
        .map((option) => option.id),
    );
    return {
      rows: options.filter((option) => first.has(option.id)),
      showAllRow: first.size < options.length,
    };
  }, [options, trimmedQuery, showAll, value, rowsShown]);

  function resetView() {
    setQuery("");
    setShowAll(false);
  }

  // Picking a row closes the menu by flipping the parent's `open` prop, which
  // Radix does NOT route through the Popover's onOpenChange wrapper below — so
  // resetting only there would leave `query`/`showAll` alive across a select and
  // reopen filtered or expanded. Route every close through here instead, so the
  // documented "each open starts collapsed and unfiltered" contract holds on the
  // most common path too.
  function close() {
    resetView();
    onOpenChange(false);
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // Each open starts collapsed and unfiltered — the whole point is that
        // the common rows are the first thing seen.
        if (!next) resetView();
        onOpenChange(next);
      }}
    >
      <PopoverTrigger asChild>
        {trigger ?? (
          <Button
            type="button"
            variant={appearance === "field" ? "outline" : "ghost"}
            size={appearance === "field" ? "md" : "sm"}
            disabled={disabled}
            aria-label={t("modelSelector.label")}
            title={t("modelSelector.label")}
            className={cn(
              "touch-target",
              appearance === "field" &&
                "w-full justify-between border-input bg-transparent px-[var(--control-px-start-md)] hover:border-border-strong hover:bg-transparent aria-expanded:bg-transparent dark:bg-input/30",
            )}
          >
            <span>{selected.label}</span>
            <ChevronDown
              data-icon="inline-end"
              aria-hidden="true"
              className={cn(appearance === "field" && "text-muted-foreground")}
            />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        side={appearance === "field" ? "bottom" : "top"}
        align="start"
        sideOffset={8}
        collisionPadding={12}
        aria-label={t("modelSelector.label")}
        // With no search field the list takes the focus, so the arrow keys work.
        onOpenAutoFocus={
          searchable
            ? undefined
            : (event) => {
                event.preventDefault();
                listRef.current?.focus();
              }
        }
        className="w-64 gap-0 overflow-hidden rounded-12 p-0 shadow-10"
      >
        {/* Filtering stays ours (shouldFilter=false): cmdk sorts matches by
            score, which would reorder the curated rows and unpin the trailing
            "show all" row from the bottom of the list. */}
        <Command
          shouldFilter={false}
          loop
          // Ctrl+K opens chat search app-wide; cmdk would also read it as
          // "previous result". Matches ChatSearchDialog / ProjectSelector.
          vimBindings={false}
          // cmdk renders this as the hidden label naming the combobox, and
          // aria-labelledby beats aria-label, so this decides the accessible
          // name. The popover keeps its own aria-label.
          label={t(searchable ? "modelSelector.searchPlaceholder" : "modelSelector.label")}
          className="bg-transparent"
        >
          {searchable ? (
            <CommandInput
              ref={searchInputRef}
              autoFocus
              aria-label={t("modelSelector.searchPlaceholder")}
              value={query}
              onValueChange={setQuery}
              placeholder={t("modelSelector.searchPlaceholder")}
            >
              {query && (
                <IconButton
                  size="sm"
                  label={t("modelSelector.clearSearch")}
                  icon={<X aria-hidden />}
                  // The button unmounts as the query empties, so focus has to be
                  // handed back or it falls to <body> and the arrow keys die.
                  onClick={() => {
                    setQuery("");
                    searchInputRef.current?.focus();
                  }}
                  className="text-muted-foreground hover:text-foreground"
                />
              )}
            </CommandInput>
          ) : null}
          <CommandList
            ref={listRef}
            label={t("modelSelector.label")}
            className="max-h-72 outline-none"
          >
            <CommandEmpty>{t("modelSelector.noMatches")}</CommandEmpty>
            <CommandGroup>
              {rows.map((option) => (
                <CommandItem
                  key={option.id}
                  value={option.id}
                  onSelect={() => {
                    onChange(option.id);
                    close();
                  }}
                  className={cn(
                    "justify-between",
                    value === option.id ? "text-info-fg" : "text-foreground",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{option.rowLabel}</span>
                  <span className="flex w-3.5 justify-center">
                    {value === option.id ? (
                      <Check className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
            {showAllRow && (
              <CommandGroup className="border-t border-border-subtle">
                <CommandItem
                  value={SHOW_ALL_VALUE}
                  onSelect={() => {
                    setShowAll(true);
                    // Keep the menu open and focus in it so the freshly
                    // revealed rows are reachable by keyboard straight away.
                    (searchInputRef.current ?? listRef.current)?.focus();
                  }}
                  className="text-muted-foreground"
                >
                  <MoreHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">
                    {t("modelSelector.showAll", { count: options.length })}
                  </span>
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
