import { Converter, CustomConverter } from "opencc-js";
import glossary from "./zh-tw-glossary.json";
import overrides from "./zh-tw-overrides.json";

// Traditional Chinese (`zh-TW`) is generated from the Simplified Chinese
// (`zh-CN`) locale files, so it never falls behind them. OpenCC converts the
// characters and Taiwan phrasing; the glossary fixes words it leaves in
// mainland usage, and an override replaces one whole string where no word rule
// fits. `pnpm i18n:zh-TW` writes the result, and i18n.test.ts fails when the
// committed files differ from it.

type Bundle = { [key: string]: string | Bundle };

/** One string's hand translation, valid while its Simplified source stays `zhCN`. */
interface Override {
  zhCN: string;
  zhTW: string;
}

const toTaiwan = Converter({ from: "cn", to: "twp" });
const applyGlossary = CustomConverter(Object.entries(glossary as Record<string, string>));

export function toTraditional(text: string): string {
  return applyGlossary(toTaiwan(text));
}

/** The `zh-TW` bundles, by namespace, from the `zh-CN` ones. */
export function traditionalBundles(simplified: Record<string, Bundle>): Record<string, Bundle> {
  const table = overrides as Record<string, Override>;
  const used = new Set<string>();
  const result = Object.fromEntries(
    Object.entries(simplified).map(([namespace, bundle]) => [
      namespace,
      traditionalBundle(namespace, bundle, table, used),
    ]),
  );
  // A renamed or deleted zh-CN key would otherwise drop its hand translation silently.
  const unused = Object.keys(table).filter((key) => !used.has(key));
  if (unused.length > 0) {
    throw new Error(
      `zh-tw-overrides.json: no zh-CN string at ${unused.join(", ")}. Move or remove the override.`,
    );
  }
  return result;
}

function traditionalBundle(
  namespace: string,
  simplified: Bundle,
  table: Record<string, Override>,
  used: Set<string>,
): Bundle {
  const convert = (bundle: Bundle, prefix: string): Bundle =>
    Object.fromEntries(
      Object.entries(bundle).map(([key, value]) => {
        const path = `${prefix}${key}`;
        if (typeof value !== "string") return [key, convert(value, `${path}.`)];
        const override = table[`${namespace}:${path}`];
        if (!override) return [key, toTraditional(value)];
        used.add(`${namespace}:${path}`);
        if (override.zhCN !== value) {
          throw new Error(
            `zh-tw-overrides.json: ${namespace}:${path} was written for "${override.zhCN}", but zh-CN now reads "${value}". Update or remove the override.`,
          );
        }
        return [key, override.zhTW];
      }),
    );
  return convert(simplified, "");
}
