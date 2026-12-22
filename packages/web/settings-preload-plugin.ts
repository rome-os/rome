import { readFileSync } from "node:fs";
import type { RsbuildPlugin } from "@rsbuild/core";

/** The lazy pages Settings opens, by the `webpackChunkName` their import in `src/App.tsx` carries. */
const SETTINGS_CHUNKS = ["settings-dialog", "settings-page", "settings-connection"];

/** The page's title once every file has settled. The phone apps wait for either one. */
const PRELOAD_DONE = "rome-settings-preload-done";
const PRELOAD_FAILED = "rome-settings-preload-failed";

/** The face Settings draws in. A browser asks for a font only once text needs it, so no build output names these. */
const FONTS = ["400", "500", "600"].map((weight) => `${weight} 1em "Funnel Sans"`);
/** The fonts come from another host, which a network may block. They hold the page this long at most. */
const FONT_WAIT_MS = 5_000;

/** A page that downloads `files` and the fonts into the web view's HTTP cache and runs none of the files. */
function settingsPreloadPage(files: string[], fontStylesheet: string): string {
  return `<!doctype html>
<meta charset="utf-8" />
<title>Rome</title>
<script>
  const read = async (file) => {
    const response = await fetch(file);
    if (!response.ok) throw new Error(file);
    await response.arrayBuffer();
  };
  const fonts = new Promise((resolve) => {
    setTimeout(resolve, ${FONT_WAIT_MS});
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = ${JSON.stringify(fontStylesheet)};
    link.onerror = resolve;
    link.onload = () =>
      Promise.allSettled(${JSON.stringify(FONTS)}.map((font) => document.fonts.load(font))).then(resolve);
    document.head.append(link);
  });
  Promise.all([fonts, ...${JSON.stringify(files)}.map(read)]).then(
    () => (document.title = "${PRELOAD_DONE}"),
    () => (document.title = "${PRELOAD_FAILED}"),
  );
</script>
`;
}

/** The dashboard's own font stylesheet address: any other address would be another cache entry. */
function fontStylesheet(): string {
  const shell = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const href = shell.match(/https:\/\/fonts\.googleapis\.com\/css2[^"]+/)?.[0];
  if (!href) throw new Error("index.html names no font stylesheet for the Settings preload page");
  return href;
}

/**
 * Emits `static/settings-preload.html`, which a phone app opens in a hidden web
 * view after Chat shows. The files it lists have hashed names and are cached
 * for a year, so Settings later loads them from the phone. It sits under
 * `static/` because a Rome without it answers 404 there, not the dashboard.
 */
export function pluginSettingsPreload(): RsbuildPlugin {
  return {
    name: "rome:settings-preload",
    apply: "build",
    setup(api) {
      api.processAssets({ stage: "report" }, ({ assets, compilation, compiler }) => {
        const entry = compilation.entrypoints.get("index");
        if (!entry) return;
        const groups = SETTINGS_CHUNKS.map((name) => compilation.namedChunkGroups.get(name));
        const missing = SETTINGS_CHUNKS.filter((_, index) => !groups[index]);
        if (missing.length > 0) {
          throw new Error(`No chunk for the Settings preload page: ${missing.join(", ")}`);
        }
        const files = new Set([entry, ...groups].flatMap((group) => group?.getFiles() ?? []));
        const list = [...files]
          .filter((file) => /\.(?:js|css)$/.test(file) && assets[file])
          .sort()
          .map((file) => `/${file}`)
          .concat("/icon.svg");
        compilation.emitAsset(
          "static/settings-preload.html",
          new compiler.webpack.sources.RawSource(settingsPreloadPage(list, fontStylesheet())),
        );
      });
    },
  };
}
