import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from "electron";

/**
 * The height of the title bar row the window's own pages draw: the dashboard's
 * (DesktopTitlebar in packages/web) and the sign-in guide's, both 3rem.
 */
const TITLE_BAR_HEIGHT = 48;

/**
 * The window's frame. A Mac keeps its traffic lights inset in the page's title
 * bar. Elsewhere the system draws minimize, maximize and close over the page's
 * top right corner, and the page leaves them room through the CSS
 * `env(titlebar-area-*)` variables.
 */
export function windowChrome(
  platform: NodeJS.Platform,
  dark: boolean,
): BrowserWindowConstructorOptions {
  if (platform === "darwin") {
    return { frame: false, titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 18 } };
  }
  return { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlay(dark) };
}

/** The window buttons over a light or a dark page: no background of their own, symbols that show. */
export function titleBarOverlay(dark: boolean): TitleBarOverlayOptions {
  return {
    color: "#00000000",
    symbolColor: dark ? "#ffffff" : "#000000",
    height: TITLE_BAR_HEIGHT,
  };
}

/**
 * Whether a page's theme color, as Electron reports it (`#rrggbb`), is dark,
 * or null when it is not a color this reads. Dark is where white symbols
 * contrast more than black ones do.
 */
export function isDarkColor(color: string): boolean | null {
  const match = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(color.trim());
  if (!match?.[1]) return null;
  const hex = match[1];
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05) > (luminance + 0.05) / 0.05;
}
