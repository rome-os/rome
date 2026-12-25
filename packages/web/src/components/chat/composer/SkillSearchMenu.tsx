import { useRef, useState } from "react";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";
import { Input } from "@/components/ui/input";
import type { SkillSummary } from "@/lib/chat-types";
import { SlashSkillMenu, type SlashSkillMenuHandle } from "./SlashSkillMenu";
import { movePickerSelection } from "./use-token-picker";

/**
 * The skill menu a button opens. What is typed to find a skill stays in the
 * menu's own field, so the message being written is never part of the search:
 * it cannot be sent or saved with it.
 */
export function SkillSearchMenu({
  open,
  onOpenChange,
  onSelect,
  onCloseAutoFocus,
  anchor,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (skill: SkillSummary) => void;
  onCloseAutoFocus: (event: Event) => void;
  anchor: React.ReactNode;
}) {
  const { t } = useTranslation("chat");
  const [query, setQuery] = useState("");
  const menuRef = useRef<SlashSkillMenuHandle>(null);
  const change = (next: boolean) => {
    setQuery("");
    onOpenChange(next);
  };

  return (
    <SlashSkillMenu
      ref={menuRef}
      open={open}
      onOpenChange={change}
      query={query.trim()}
      onSelect={(skill) => {
        change(false);
        onSelect(skill);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      anchor={anchor}
      searchField={
        <div className="shrink-0 border-b border-border">
          <Input
            variant="plain"
            icon={<Search aria-hidden />}
            // The menu holds the focus while it is open, so an edge marks nothing.
            className="focus-visible:outline-transparent"
            aria-label={t("slashSkill.searchPlaceholder")}
            placeholder={t("slashSkill.searchPlaceholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeCompositionEvent(event)) return;
              if (movePickerSelection(event, menuRef.current)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                menuRef.current?.acceptSelected();
              }
            }}
          />
        </div>
      }
    />
  );
}
