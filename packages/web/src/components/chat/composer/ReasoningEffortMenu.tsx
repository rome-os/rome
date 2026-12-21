import { useTranslation } from "react-i18next";
import { Check, ChevronDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LABEL_KEYS,
  REASONING_EFFORT_OPTIONS,
} from "@/lib/chat-constants";
import type { ReasoningEffort } from "@/lib/chat-types";

export interface ReasoningEffortMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: ReasoningEffort;
  onChange: (next: ReasoningEffort) => void;
  disabled: boolean;
}

export function ReasoningEffortMenu({
  open,
  onOpenChange,
  value,
  onChange,
  disabled,
}: ReasoningEffortMenuProps) {
  const { t } = useTranslation("chat");

  // A value this build does not know shows as the default effort.
  const selectedLabelKey =
    REASONING_EFFORT_LABEL_KEYS[value] ?? REASONING_EFFORT_LABEL_KEYS[DEFAULT_REASONING_EFFORT];

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          className="touch-target"
          aria-label={t("reasoningEffort.label")}
          title={t("reasoningEffort.label")}
        >
          <span>{t(selectedLabelKey)}</span>
          <ChevronDown data-icon="inline-end" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        side="top"
        align="end"
        className="w-44 rounded-12 border-border bg-surface p-2 shadow-10"
      >
        {REASONING_EFFORT_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.id}
            onSelect={() => onChange(option.id)}
            className={cn(
              "justify-between rounded-8 px-3 py-2 text-ui",
              value === option.id ? "text-info-fg" : "text-foreground",
            )}
          >
            <span>{t(option.labelKey)}</span>
            {value === option.id && <Check className="h-4 w-4 shrink-0" aria-hidden="true" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
