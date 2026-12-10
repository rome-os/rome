import { useEffect, useState } from "react";
import { type DesktopLocale, romeApi } from "@/lib/rome-api";

/** The app's language, following changes from the picker or the open Rome. */
export function useDesktopLocale(): DesktopLocale {
  const [locale, setLocale] = useState<DesktopLocale>("en");
  useEffect(() => {
    let changed = false;
    const off = romeApi.on("locale:changed", (next) => {
      changed = true;
      setLocale(next);
    });
    void romeApi.locale
      .get()
      .then((next) => {
        if (!changed) setLocale(next);
      })
      .catch(console.error);
    return () => {
      changed = true;
      off();
    };
  }, []);
  return locale;
}
