import { isForSearch } from "@/components/connections/search-field";
import { Dialog, DialogTitle } from "@/components/ui/dialog";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { SettingsBackContext, type SettingsBackStep } from "@/hooks/use-settings-back";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { ArrowLeft, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router-dom";
import { settingsMenuTabs, normalizeTab, TABS, tabToSlug } from "./SettingsTabPage";
import "./settings-flat.css";

/**
 * Settings, over the page the guardian came from: a menu of its sections beside
 * the section itself. Every `/settings` address opens here, so links and OAuth
 * returns need no change. `onClose` leaves Settings.
 */
export default function SettingsDialog({
  onClose: close,
  children,
}: {
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { pathname } = useLocation();
  const activeSlug = pathname.split("/")[2] ?? tabToSlug(TABS[0]);
  // Focus starts on the section, so nothing wears a ring until the keyboard moves.
  const section = useRef<HTMLDivElement>(null);
  const [steps, setSteps] = useState<SettingsBackStep[]>([]);
  const step = steps.at(-1);
  const back = step?.back;
  const activeTab = normalizeTab(activeSlug);
  useDocumentTitle([activeTab ? t(`tabs.${activeTab}` as const) : null, t("page.title")], "dialog");

  return (
    <Dialog
      open
      onClose={close}
      size="lg"
      data-settings-flat=""
      initialFocusRef={section}
      // Spread, since the kit's prop list leaves this out: in a drilled-in view,
      // Escape steps back one level rather than leaving Settings.
      {...{
        onEscapeKeyDown: (event: KeyboardEvent) => {
          if (isForSearch(event)) {
            event.preventDefault();
            return;
          }
          if (!back) return;
          event.preventDefault();
          back();
        },
      }}
      // The widest it gets is the menu, a section's 42rem column and that column's
      // padding, so the column's right edge meets the close button.
      className="flex h-[min(760px,calc(100dvh-2rem))] max-w-[946px] flex-col overflow-hidden p-0 max-sm:h-dvh max-sm:rounded-none sm:w-[calc(100vw-2rem)] sm:flex-row"
    >
      <div className="flex shrink-0 flex-col gap-3 border-border p-3 max-sm:border-b sm:w-52 sm:border-r">
        <DialogTitle className="flex h-8 items-center px-2 text-section">
          {t("page.title")}
        </DialogTitle>
        <nav aria-label={t("page.title")} className="overflow-x-auto">
          <ul className="flex gap-1 sm:flex-col">
            {settingsMenuTabs().map((tab) => {
              const slug = tabToSlug(tab);
              const active = slug === activeSlug;
              return (
                <li key={tab}>
                  <Link
                    to={`/settings/${slug}`}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex h-8 items-center rounded-8 px-2 text-ui whitespace-nowrap transition-colors duration-150",
                      active
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {t(`tabs.${tab}` as const)}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>
      {/* The section scrolls below a strip that holds its title, or the way back
          from a drilled-in view, and the close button. The strip stands in for the
          page's own top padding. On a phone the menu sits right above the section
          and names it, so the strip shows only for the way back. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-app-canvas">
        <div
          className={cn(
            "flex h-12 shrink-0 items-center px-4 sm:h-14 sm:px-6 sm:pr-12 lg:pl-8",
            !back && "max-sm:hidden",
          )}
        >
          {back ? (
            <Button type="button" variant="ghost" size="sm" className="-ml-2" onClick={back}>
              <ArrowLeft data-icon="inline-start" aria-hidden />
              {step?.label ?? (activeTab && t(`tabs.${activeTab}` as const))}
            </Button>
          ) : (
            activeTab && (
              <h2 className="truncate text-title text-foreground">
                {t(`tabs.${activeTab}` as const)}
              </h2>
            )
          )}
        </div>
        <ScrollArea
          className="min-h-0 flex-1"
          viewportRef={section}
          viewportProps={{ tabIndex: -1 }}
          viewportClassName={cn(
            "sm:[&>div>[data-slot=page]]:pt-0",
            back && "[&>div>[data-slot=page]]:pt-0",
          )}
        >
          <SettingsBackContext.Provider value={setSteps}>{children}</SettingsBackContext.Provider>
        </ScrollArea>
      </div>
      <IconButton
        label={t("common.close")}
        size="sm"
        className="absolute top-7 right-4 -mr-[var(--control-action-offset-sm)] -translate-y-1/2 sm:right-5 lg:right-7"
        onClick={close}
        icon={<X aria-hidden />}
      />
    </Dialog>
  );
}
