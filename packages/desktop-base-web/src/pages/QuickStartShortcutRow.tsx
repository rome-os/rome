import { type KeyboardEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { errorMessage, type QuickStartShortcut, romeApi } from "@/lib/rome-api";

/** Keys that only modify another: a press of one alone is not a shortcut yet. */
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);

/**
 * The quick start key: pressing it anywhere opens a box for a message to Rome.
 * Clicking the key records a new one; Esc or clicking away keeps the old one.
 * Nothing shows where the app has no quick start.
 */
export function QuickStartShortcutRow() {
  const [shortcut, setShortcut] = useState<QuickStartShortcut | null>(null);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    romeApi.quickStartShortcut
      .get()
      .then((value) => {
        if (!cancelled) setShortcut(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const record = (next: boolean) => {
    setRecording(next);
    romeApi.quickStartShortcut.record(next).catch(() => {});
  };

  const save = async (press: Parameters<typeof romeApi.quickStartShortcut.set>[0]) => {
    setError(null);
    try {
      setShortcut(await romeApi.quickStartShortcut.set(press));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      record(false);
      return;
    }
    if (MODIFIER_KEYS.has(event.key)) return;
    setRecording(false);
    void save({
      code: event.code,
      meta: event.metaKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
      shift: event.shiftKey,
    }).finally(() => {
      romeApi.quickStartShortcut.record(false).catch(() => {});
    });
  };

  if (!shortcut) return null;

  const taken = shortcut.accelerator !== null && !shortcut.registered;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm">Quick Start</span>
        <div className="flex items-center gap-2">
          {shortcut.accelerator && !recording && (
            <Button size="sm" variant="ghost" onClick={() => void save(null)}>
              Turn off
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="min-w-28 font-mono"
            aria-label={recording ? "Type a shortcut" : "Change the quick start shortcut"}
            onClick={() => {
              setError(null);
              record(!recording);
            }}
            onKeyDown={handleKeyDown}
            onBlur={() => {
              if (recording) record(false);
            }}
          >
            {recording ? "Type a shortcut…" : (shortcut.label ?? "Off")}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : taken ? (
        <p className="text-sm text-destructive">
          {shortcut.label} is used by another app. Choose another shortcut.
        </p>
      ) : null}
    </div>
  );
}
