// Writes every platform file from the token sources, or with `--check` fails
// when a committed file differs from what the sources produce.
//
//   pnpm tokens          write
//   pnpm tokens:check    compare, exit 1 on drift

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { assets, type Colors, type Mode, tokenBoard, type WebTokens } from "./board.ts";
import { parseCss } from "./color.ts";
import { kotlinColors, swiftPalette, webPalettes } from "./emit.ts";
import { palette, Tokens } from "./tokens.ts";

export const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(PACKAGE, "../..");
export const BOARD_DIR = ".artideck/artifacts/artboard/rome-design-tokens";

export const OUTPUTS = {
  web: "packages/web/src/lib/palettes.generated.ts",
  swift: "ios/Rome/Design/PaletteTokens.generated.swift",
  kotlin: "android/app/src/main/java/cc/romeos/mobile/ui/RomeColors.kt",
} as const;

type ThemeDefinition = {
  id: string;
  palette: Record<string, string>;
  light: Record<string, string>;
  dark: Record<string, string>;
};

/** A theme half's semantic tokens resolved: its colors, and its shadow steps as CSS. */
export function webTokens(theme: ThemeDefinition, mode: Mode): WebTokens {
  const resolve = (v: string): string => {
    const m = v.match(/^var\(--([a-z0-9-]+)\)$/);
    return m ? resolve(theme.palette[m[1] as string] ?? theme[mode][m[1] as string] ?? "") : v;
  };
  const colors: Colors = {};
  const shadows: Record<string, string> = {};
  for (const [name, raw] of Object.entries(theme[mode])) {
    const v = resolve(raw);
    if (name.startsWith("rome-shadow-")) {
      shadows[name] = v;
      continue;
    }
    const mix = v.match(/^color-mix\(in srgb, (.+) (\d+)%, transparent\)$/);
    if (mix)
      colors[name] = {
        ...parseCss(mix[1] === "black" ? "#000000" : resolve(mix[1] as string)),
        a: Number(mix[2]) / 100,
      };
    else colors[name] = parseCss(v);
  }
  return { colors, shadows };
}

/** Every generated file, path relative to the repo → content. */
export async function outputs(tokens: Tokens): Promise<Map<string, string>> {
  const files = new Map<string, string>([
    [OUTPUTS.web, webPalettes(tokens)],
    [OUTPUTS.swift, swiftPalette(tokens)],
    [OUTPUTS.kotlin, kotlinColors(tokens)],
  ]);
  // Only Ember's semantic mapping comes from themes.ts. Its palette is the one
  // computed here, since themes.ts reads the generated file on disk, which this
  // run may be about to rewrite.
  const { BUILTIN_THEMES } = (await import("../../web/src/lib/themes.ts")) as {
    BUILTIN_THEMES: ThemeDefinition[];
  };
  const found = BUILTIN_THEMES.find((t) => t.id === "ember") as ThemeDefinition;
  const ember = { ...found, palette: palette(tokens, "ember") };
  const board = tokenBoard(
    tokens,
    { light: webTokens(ember, "light"), dark: webTokens(ember, "dark") },
    assets(REPO),
  );
  for (const f of board) files.set(join(BOARD_DIR, f.path), f.content);
  return files;
}

async function main() {
  const check = process.argv.includes("--check");
  const tokens = Tokens.read(join(PACKAGE, "tokens"));
  const files = await outputs(tokens);
  const stale: string[] = [];
  for (const [path, content] of files) {
    const abs = join(REPO, path);
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    if (current === content) continue;
    if (check) stale.push(path);
    else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
      console.log(`wrote ${path}`);
    }
  }
  // A board page no source produces any more.
  const pages = join(REPO, BOARD_DIR, "pages");
  if (existsSync(pages)) {
    for (const name of readdirSync(pages)) {
      const path = relative(REPO, join(pages, name));
      if (files.has(path)) continue;
      if (check) stale.push(`${path} (no longer generated)`);
      else {
        rmSync(join(REPO, path));
        console.log(`removed ${path}`);
      }
    }
  }
  if (stale.length) {
    console.error(
      `Out of date:\n${stale.map((p) => `  ${p}`).join("\n")}\nRun \`pnpm tokens\` and commit the result.`,
    );
    process.exit(1);
  }
  if (check) console.log("Generated token files are up to date.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
