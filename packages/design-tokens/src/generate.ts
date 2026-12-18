// Writes every platform file from the token sources, or with `--check` fails
// when a committed file differs from what the sources produce.
//
//   pnpm tokens          write
//   pnpm tokens:check    compare, exit 1 on drift

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { kotlinColors, swiftPalette, webPalettes } from "./emit.ts";
import { Tokens } from "./tokens.ts";

export const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(PACKAGE, "../..");

export const OUTPUTS = {
  web: "packages/web/src/lib/palettes.generated.ts",
  swift: "ios/Rome/Design/PaletteTokens.generated.swift",
  kotlin: "android/app/src/main/java/cc/romeos/mobile/ui/RomeColors.kt",
} as const;

/** Every generated file, path relative to the repo → content. */
export async function outputs(tokens: Tokens): Promise<Map<string, string>> {
  return new Map<string, string>([
    [OUTPUTS.web, webPalettes(tokens)],
    [OUTPUTS.swift, swiftPalette(tokens)],
    [OUTPUTS.kotlin, kotlinColors(tokens)],
  ]);
}

async function main() {
  const check = process.argv.includes("--check");
  const tokens = Tokens.read(join(PACKAGE, "tokens"));
  const stale: string[] = [];
  for (const [path, content] of await outputs(tokens)) {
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
  if (stale.length) {
    console.error(
      `Out of date:\n${stale.map((p) => `  ${p}`).join("\n")}\nRun \`pnpm tokens\` and commit the result.`,
    );
    process.exit(1);
  }
  if (check) console.log("Generated token files are up to date.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
