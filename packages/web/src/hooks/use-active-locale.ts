import { useTranslation } from "react-i18next";

/** The language the dashboard shows, as `getActiveLocale` reads it, and a
 *  render again whenever the guardian switches it. */
export function useActiveLocale(): string {
  const { i18n } = useTranslation();
  return i18n.resolvedLanguage || i18n.language || "en";
}
