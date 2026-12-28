import { createInstance } from "i18next";
import { useEffect, useState } from "react";
import { I18nextProvider, initReactI18next } from "react-i18next";
import en from "../../i18n/locales/en/chat.json";
import zhCN from "../../i18n/locales/zh-CN/chat.json";
import zhTW from "../../i18n/locales/zh-TW/chat.json";
import type { ReplyPicture } from "../../lib/reply-pictures";
import {
  applyTheme,
  applyThemeName,
  DEFAULT_THEME_NAME,
  getThemeDefinitions,
} from "../../lib/theme";
import { ImagePreviewContent } from "./composer/ImagePreviewContent";

/** What the window shows, as the desktop app's main process puts it in the address. */
interface View {
  pictures: ReplyPicture[];
  index: number;
  dark: boolean;
  theme: string;
  /** The desktop app's language: `en`, `zh-Hans`, `zh-Hant` or `ja`. */
  locale: string;
}

const LANGUAGES: Record<string, string> = { "zh-Hans": "zh-CN", "zh-Hant": "zh-TW" };

// The dashboard's instance detects its language and carries every page's
// words. This window is told its language and needs the viewer's words alone.
const i18n = createInstance();
void i18n.use(initReactI18next).init({
  fallbackLng: "en",
  defaultNS: "chat",
  interpolation: { escapeValue: false },
  resources: { en: { chat: en }, "zh-CN": { chat: zhCN }, "zh-TW": { chat: zhTW } },
});

function readView(): View | null {
  try {
    return JSON.parse(decodeURIComponent(window.location.hash.slice(1))) as View;
  } catch {
    return null;
  }
}

/**
 * The page of the desktop app's picture window, which the app carries and
 * opens without the dashboard. Its address holds the pictures after `#`, and a
 * new address shows other pictures in the same window. The app answers this
 * page's requests for the Rome's own pictures with the Rome's session.
 */
export function PictureWindow() {
  const [view, setView] = useState(readView);
  // Each address starts the viewer afresh, at its own picture and zoom.
  const [opened, setOpened] = useState(0);

  useEffect(() => {
    const onHash = () => {
      setView(readView());
      setOpened((count) => count + 1);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") window.close();
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    if (!view) return;
    const language = LANGUAGES[view.locale] ?? "en";
    applyTheme(view.dark ? "dark" : "light");
    // The Rome may be newer than the app, with a theme this page does not carry.
    const known = getThemeDefinitions().some(({ id }) => id === view.theme);
    applyThemeName(known ? view.theme : DEFAULT_THEME_NAME);
    document.documentElement.lang = language;
    void i18n.changeLanguage(language);
  }, [view]);

  if (!view) return null;
  return (
    <I18nextProvider i18n={i18n}>
      <ImagePreviewContent
        key={opened}
        standalone
        inReply
        img={null}
        modalState="LOADED"
        isZoomImgLoaded
        buttonUnzoom={<span />}
        onUnzoom={() => window.close()}
        pictures={() => ({ pictures: view.pictures, index: view.index, root: null })}
      />
    </I18nextProvider>
  );
}
