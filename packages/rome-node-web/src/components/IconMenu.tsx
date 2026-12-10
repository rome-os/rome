import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import { IconButton } from "@rome-os/ui/icon-button";

export interface IconMenuItem {
  label: string;
  onSelect: () => void;
  checked?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  separator?: boolean;
}

interface IconMenuProps {
  label: string;
  icon: ReactNode;
  items: IconMenuItem[];
  className?: string;
}

function menuButtons(menu: HTMLDivElement | null) {
  return Array.from(menu?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
}

// The Node Web bundle cannot fit the shared Radix dropdown menu.
export function IconMenu({ label, icon, items, className = "" }: IconMenuProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusIndex = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    if (pendingFocusIndex.current !== null) {
      menuButtons(menuRef.current).at(pendingFocusIndex.current)?.focus();
      pendingFocusIndex.current = null;
    }

    function onOutsideInteraction(event: Event) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }

    function onDocumentKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    document.addEventListener("pointerdown", onOutsideInteraction);
    document.addEventListener("focusin", onOutsideInteraction);
    document.addEventListener("keydown", onDocumentKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutsideInteraction);
      document.removeEventListener("focusin", onOutsideInteraction);
      document.removeEventListener("keydown", onDocumentKeyDown);
    };
  }, [open]);

  function openAndFocus(index: number) {
    if (open) {
      menuButtons(menuRef.current).at(index)?.focus();
    } else {
      pendingFocusIndex.current = index;
      setOpen(true);
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const buttons = menuButtons(menuRef.current);
    const current = buttons.findIndex((button) => button === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        event.preventDefault();
        buttons[(current + step + buttons.length) % buttons.length]?.focus();
        break;
      }
      case "Home":
      case "End":
        event.preventDefault();
        buttons.at(event.key === "Home" ? 0 : -1)?.focus();
        break;
      case "Tab":
        triggerRef.current?.focus();
        setOpen(false);
        break;
    }
  }

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <IconButton
        ref={triggerRef}
        label={label}
        size="sm"
        icon={icon}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(event) => {
          if (!open && event.detail === 0) openAndFocus(0);
          else setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openAndFocus(event.key === "ArrowDown" ? 0 : -1);
          }
        }}
      />
      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={handleMenuKeyDown}
          className="absolute right-0 top-full z-50 mt-1 min-w-32 overflow-hidden rounded-12 bg-popover p-1 text-popover-foreground shadow-4 ring-1 ring-foreground/10"
        >
          {items.map((item) => (
            <div key={item.label} role="presentation">
              {item.separator ? <div role="separator" className="my-1 h-px bg-border" /> : null}
              <button
                type="button"
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                tabIndex={-1}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                  item.onSelect();
                }}
                className={`flex min-h-[var(--control-min-h)] w-full items-center justify-between gap-2 whitespace-nowrap rounded-8 px-2 py-1 text-left text-ui -outline-offset-2 select-none enabled:cursor-pointer disabled:opacity-50 ${
                  item.destructive
                    ? "text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10"
                    : "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
                }`}
              >
                {item.label}
                {item.checked !== undefined ? (
                  <Check
                    aria-hidden="true"
                    className={`size-4 ${item.checked ? "" : "invisible"}`}
                  />
                ) : null}
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
