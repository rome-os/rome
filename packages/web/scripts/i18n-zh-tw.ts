// Writes the Traditional Chinese locale files from the Simplified ones.
// Run after changing anything under locales/zh-CN, zh-tw-glossary.json or
// zh-tw-overrides.json: `pnpm i18n:zh-TW`.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { traditionalBundles } from "../src/i18n/zh-tw";

const locales = fileURLToPath(new URL("../src/i18n/locales/", import.meta.url));
const source = join(locales, "zh-CN");
const target = join(locales, "zh-TW");
const namespaces = readdirSync(source)
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.replace(/\.json$/, ""));

const bundles = traditionalBundles(
  Object.fromEntries(
    namespaces.map((ns) => [ns, JSON.parse(readFileSync(join(source, `${ns}.json`), "utf8"))]),
  ),
);
mkdirSync(target, { recursive: true });
for (const [ns, bundle] of Object.entries(bundles)) {
  writeFileSync(join(target, `${ns}.json`), `${JSON.stringify(bundle, null, 2)}\n`);
}
