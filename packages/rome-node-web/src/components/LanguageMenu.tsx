import { Languages } from "lucide-react";
import { LOCALE_OPTIONS, type Locale } from "../i18n";
import { IconMenu } from "./IconMenu.js";

export interface LanguageMenuProps {
  locale: Locale;
  label: string;
  onSelectLocale: (locale: Locale) => void;
}

export function LanguageMenu({ locale, label, onSelectLocale }: LanguageMenuProps) {
  return (
    <IconMenu
      label={label}
      icon={<Languages />}
      items={LOCALE_OPTIONS.map((option) => ({
        label: option.label,
        checked: option.value === locale,
        onSelect: () => onSelectLocale(option.value),
      }))}
    />
  );
}
