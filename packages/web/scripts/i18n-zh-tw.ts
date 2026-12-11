// Writes the Traditional Chinese locale files from the Simplified ones.
// Run after changing anything under locales/zh-CN, zh-tw-glossary.json or
// zh-tw-overrides.json: `pnpm i18n:zh-TW`.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { traditionalBundle } from "../src/i18n/zh-tw";

const locales = fileURLToPath(new URL("../src/i18n/locales/", import.meta.url));
const source = join(locales, "zh-CN");
const target = join(locales, "zh-TW");
mkdirSync(target, { recursive: true });

for (const file of readdirSync(source).filter((name) => name.endsWith(".json"))) {
  const simplified = JSON.parse(readFileSync(join(source, file), "utf8"));
  const traditional = traditionalBundle(file.replace(/\.json$/, ""), simplified);
  writeFileSync(join(target, file), `${JSON.stringify(traditional, null, 2)}\n`);
}
