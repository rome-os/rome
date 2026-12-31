import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * The yellow Grant access beside Let Rome use this Mac, shown while the switch is on and a macOS
 * grant for Computer Use is missing. It never changes the switch itself. `iconOnly` draws a
 * warning icon in place of the words, for the narrow account menu.
 */
export function ComputerUseGrantHint({
  onGrant,
  disabled,
  iconOnly = false,
}: {
  onGrant: () => void;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  const { t } = useTranslation("common");
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size={iconOnly ? "icon-xs" : "xs"}
            disabled={disabled}
            variant={iconOnly ? "ghost" : "secondary"}
            aria-label={iconOnly ? t("thisComputer.grantAccess") : undefined}
            className={
              iconOnly
                ? // A near miss would toggle the row, so the hit area grows on every side but the switch's.
                  "relative -my-1 before:absolute before:inset-y-[-3px] before:right-0 before:-left-1 hover:bg-warning-bg dark:hover:bg-warning-bg"
                : "bg-warning-bg text-warning-fg hover:bg-warning-bg/80"
            }
            onClick={(event) => {
              // Inside the account menu's row, a click here must not toggle the switch too.
              event.stopPropagation();
              onGrant();
            }}
          >
            {iconOnly ? (
              // The highlighted menu row recolors all it holds, the icon's own strokes included.
              <TriangleAlert aria-hidden className="size-4 text-warning! **:text-warning!" />
            ) : (
              t("thisComputer.grantAccess")
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("thisComputer.grantHint")}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
