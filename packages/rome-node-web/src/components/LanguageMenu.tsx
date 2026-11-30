// Local popover menu instead of @rome-os/ui/dropdown-menu to stay under the 150 KiB gzip bundle budget in rsbuild.config.ts.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Check, Languages } from "lucide-react";
import { IconButton } from "@rome-os/ui/icon-button";
import { LOCALE_OPTIONS, type Locale } from "../i18n";

export interface LanguageMenuProps {
  locale: Locale;
  label: string;
  onSelectLocale: (locale: Locale) => void;
}

export function LanguageMenu({ locale, label, onSelectLocale }: LanguageMenuProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusIndexRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      pendingFocusIndexRef.current = null;
      return;
    }

    if (pendingFocusIndexRef.current !== null) {
      const target = itemRefs.current[pendingFocusIndexRef.current];
      pendingFocusIndexRef.current = null;
      target?.focus();
    }

    function onPointerDown(event: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function onDocumentKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onDocumentKeyDown);
    };
  }, [open]);

  function openAndFocus(index: number) {
    if (open) {
      itemRefs.current[index]?.focus();
      return;
    }
    pendingFocusIndexRef.current = index;
    setOpen(true);
  }

  function handleTriggerClick(event: MouseEvent<HTMLButtonElement>) {
    if (open) {
      setOpen(false);
      return;
    }
    if (event.detail === 0) {
      openAndFocus(0);
    } else {
      setOpen(true);
    }
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openAndFocus(0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openAndFocus(LOCALE_OPTIONS.length - 1);
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const count = LOCALE_OPTIONS.length;
    const currentIndex = itemRefs.current.findIndex((el) => el === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[(currentIndex + 1 + count) % count]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      itemRefs.current[(currentIndex - 1 + count) % count]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      itemRefs.current[count - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  function handleSelect(next: Locale) {
    onSelectLocale(next);
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div ref={containerRef} className="relative">
      <IconButton
        ref={triggerRef}
        label={label}
        size="sm"
        icon={<Languages />}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      />
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-50 mt-1 min-w-32 overflow-hidden rounded-12 bg-popover p-1 text-popover-foreground shadow-4 ring-1 ring-foreground/10"
        >
          {LOCALE_OPTIONS.map((option, index) => {
            const selected = option.value === locale;
            return (
              <button
                key={option.value}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => handleSelect(option.value)}
                className="relative flex min-h-[var(--control-min-h)] w-full cursor-pointer items-center gap-2 rounded-8 py-1 pl-2 pr-8 text-left text-ui outline-hidden select-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
              >
                <span>{option.label}</span>
                {selected ? (
                  <span
                    className="pointer-events-none absolute right-2 flex items-center justify-center"
                    aria-hidden
                  >
                    <Check className="size-4" />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
