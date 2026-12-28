import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));
const rendererOutDir = fileURLToPath(new URL("../desktop/src/renderer", import.meta.url));

const ENTRY_TITLES: Record<string, string> = {
  onboarding: "Rome",
  audit: "Computer Use Log",
  pictures: "Rome",
};

export default defineConfig({
  plugins: [pluginReact()],
  resolve: {
    alias: {
      "@": srcDir,
    },
  },
  source: {
    entry: {
      onboarding: resolve(srcDir, "entries/onboarding.tsx"),
      audit: resolve(srcDir, "entries/audit.tsx"),
      pictures: resolve(srcDir, "entries/pictures.tsx"),
    },
  },
  html: {
    // Pictures load from anywhere a chat may show them, so that page has its own policy.
    template: ({ entryName }) => (entryName === "pictures" ? "./pictures.html" : "./index.html"),
    scriptLoading: "module",
    title: ({ entryName }) => ENTRY_TITLES[entryName] ?? "Rome",
  },
  server: {
    port: 9000,
  },
  output: {
    target: "web",
    distPath: { root: rendererOutDir },
    cleanDistPath: true,
    assetPrefix: "./",
  },
});
