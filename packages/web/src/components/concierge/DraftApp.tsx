import { AppWindow, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { InstalledAppCard } from "@rome/api-types/apps";
import { ComposerChip } from "@/components/chat/composer/ComposerChip";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { EmptyState, EmptyStateTitle } from "@/components/ui/empty-state";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { canChatWithApp } from "@/hooks/use-app-lifecycle";
import { useAppsList } from "@/hooks/use-apps";
import { useAppLastOpened } from "@/hooks/use-recent-apps";
import { isHiddenInLauncher } from "@/lib/chat-helpers";

function AppIcon({ app }: { app: Pick<InstalledAppCard, "iconUrl"> | undefined }) {
  return app?.iconUrl ? (
    <img src={app.iconUrl} alt="" aria-hidden className="size-3.5 shrink-0 rounded-4" />
  ) : (
    <AppWindow aria-hidden className="size-3.5 shrink-0" />
  );
}

/**
 * The app a new topic chat is with, picked on its blank page beside its
 * working folders, before the first message starts it as an app chat
 * (docs/domains/chats.md#app-chat). Only a running app with a page is
 * offered, the ones opened last first. Picked, it shows as a chip whose ×
 * makes the draft a plain topic chat again.
 */
export function DraftApp({
  appId,
  onChange,
  disabled = false,
}: {
  appId: string | null;
  onChange: (appId: string | null) => void;
  /** While the first send starts the chat with this app, it cannot change. */
  disabled?: boolean;
}) {
  const { t } = useTranslation("chat");
  const { apps } = useAppsList();
  const lastOpened = useAppLastOpened();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const offered = useMemo(() => {
    const opened = (app: InstalledAppCard) => Date.parse(lastOpened[app.id] ?? "") || 0;
    return (apps ?? [])
      .filter((app) => canChatWithApp(app) && app.status === "active" && !isHiddenInLauncher(app))
      .sort((a, b) => opened(b) - opened(a) || a.displayName.localeCompare(b.displayName));
  }, [apps, lastOpened]);

  if (appId) {
    const app = apps?.find((candidate) => candidate.id === appId);
    const name = app?.displayName ?? appId;
    return (
      <ComposerChip
        data-draft-app={appId}
        className="max-w-full text-muted-foreground transition-colors hover:text-foreground"
        icon={<AppIcon app={app} />}
        removeLabel={t("concierge.removeApp", { name })}
        removeOnHover
        onRemove={disabled ? undefined : () => onChange(null)}
      >
        {name}
      </ComposerChip>
    );
  }

  // Filtered here, as the add-tab picker does: cmdk's fuzzy matcher would
  // rank and highlight an app the search did not name.
  const q = query.trim().toLowerCase();
  const shown = offered.filter(
    (app) => !q || app.displayName.toLowerCase().includes(q) || app.id.toLowerCase().includes(q),
  );
  const close = () => {
    setOpen(false);
    setQuery("");
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          // The working folders' add button, beside it.
          className="rounded-8 border border-dashed border-border px-2 text-badge text-subtle-foreground hover:text-muted-foreground"
          disabled={disabled}
          data-choose-app
        >
          <Plus aria-hidden />
          {t("concierge.chooseApp")}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={t("concierge.chooseApp")}
        className="w-72 gap-0 overflow-hidden p-0"
      >
        <Command
          shouldFilter={false}
          loop
          vimBindings={false}
          label={t("concierge.searchApps")}
          className="bg-transparent"
        >
          <CommandInput
            autoFocus
            aria-label={t("concierge.searchApps")}
            value={query}
            onValueChange={setQuery}
            placeholder={t("concierge.searchApps")}
          />
          {shown.length === 0 ? (
            <EmptyState className="min-h-0 py-6">
              <EmptyStateTitle>
                {q ? t("concierge.noAppMatches", { query: query.trim() }) : t("concierge.noApps")}
              </EmptyStateTitle>
            </EmptyState>
          ) : null}
          <CommandList className="max-h-[280px]">
            {shown.length > 0 ? (
              <CommandGroup>
                {shown.map((app) => (
                  <CommandItem
                    key={app.id}
                    value={`app:${app.id}`}
                    onSelect={() => {
                      close();
                      onChange(app.id);
                    }}
                  >
                    {app.iconUrl ? (
                      <img src={app.iconUrl} alt="" className="size-4 rounded-4" />
                    ) : (
                      <AppWindow className="text-subtle-foreground" />
                    )}
                    <span className="truncate">{app.displayName}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
