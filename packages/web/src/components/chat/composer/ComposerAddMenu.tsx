import { type RefObject, useRef, useState } from "react";
import { Paperclip, Plus, SquareSlash } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** The composers' `+`: a menu of what a message can take besides its text. */
export function ComposerAddMenu({
  textareaRef,
  disabled,
  slashDisabled,
  onAddFiles,
  onSlashCommands,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean;
  /** Turns off the slash commands row alone, as while dictation holds the field. */
  slashDisabled: boolean;
  onAddFiles: () => void;
  /** Runs inside the tap, so it can focus the field and a phone shows its keyboard. */
  onSlashCommands: () => void;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const touchedRef = useRef(false);
  const wasTypingRef = useRef(false);
  if (disabled && open) setOpen(false);

  return (
    // Not modal: a modal menu holds the focus until it has closed, and the
    // slash commands need it in the field at once.
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (next) wasTypingRef.current = document.activeElement === textareaRef.current;
        setOpen(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={t("composer.addMenu")}
          title={t("composer.addMenu")}
          className="touch-target"
          // The menu opens on the press and takes the focus from the field. On
          // a phone that brings the quick bar back under the finger, and the
          // tap would end on it. So a touch opens the menu once the tap is over.
          onPointerDown={(event) => {
            touchedRef.current = event.pointerType === "touch";
            if (touchedRef.current) event.preventDefault();
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            // Assistive technology can click with no press before it, which counts as detail 0.
            if (!touchedRef.current && event.detail !== 0) return;
            touchedRef.current = false;
            if (!open) wasTypingRef.current = document.activeElement === textareaRef.current;
            setOpen(!open);
          }}
        >
          <Plus aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        // Back to the message, when the menu took the focus from it.
        onCloseAutoFocus={(event) => {
          if (!wasTypingRef.current || document.activeElement !== document.body) return;
          event.preventDefault();
          textareaRef.current?.focus();
        }}
      >
        <DropdownMenuItem onSelect={onAddFiles}>
          <Paperclip aria-hidden />
          {t("composer.addFiles")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={slashDisabled} onSelect={onSlashCommands}>
          <SquareSlash aria-hidden />
          {t("composer.slashCommands")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
