import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { nativeColors, pairContrast, TEXT_PAIRS } from "./checks.ts";
import { lstar, over } from "./color.ts";
import { outputs, PACKAGE, REPO } from "./generate.ts";
import { native, palette, THEME_IDS, Tokens } from "./tokens.ts";

const tokens = Tokens.read(join(PACKAGE, "tokens"));

describe("the token source", () => {
  it("resolves aliases, $extends and alpha", () => {
    const t = new Tokens({
      base: {
        $type: "color",
        a: { "1": { $value: { colorSpace: "srgb", components: [1, 0, 0], hex: "#ff0000" } } },
      },
      theme: {
        $type: "color",
        a: {
          $extends: "{base.a}",
          "2": { $value: "{base.a.1}", $extensions: { "cc.romeos": { alpha: 0.5 } } },
        },
      },
    });
    assert.deepEqual(
      t.children("theme.a").map((x) => x.path),
      ["theme.a.1", "theme.a.2"],
    );
    const c = t.color("theme.a.2");
    assert.equal(c.source, "base.a.1");
    assert.equal(c.alpha, 0.5);
  });

  it("refuses an alias cycle", () => {
    const t = new Tokens({ x: { $type: "color", a: { $value: "{x.b}" }, b: { $value: "{x.a}" } } });
    assert.throws(() => t.color("x.a"), /cycle/);
  });

  it("gives every theme the same primitive names, in the same order", () => {
    const names = Object.keys(palette(tokens, "ember"));
    for (const id of THEME_IDS) assert.deepEqual(Object.keys(palette(tokens, id)), names, id);
  });

  it("lists the same native names in both appearances", () => {
    const { light, dark } = native(tokens);
    assert.deepEqual(
      light.map((c) => c.name),
      dark.map((c) => c.name),
    );
  });
});

describe("the apps' dark surfaces", () => {
  const dark = nativeColors(tokens, "dark", "android");
  const page = dark.bg;
  assert.ok(page);
  const l = (name: string) => {
    const c = dark[name];
    assert.ok(c, name);
    return lstar(c.a < 1 ? over(c, page) : c);
  };

  it("never sit below the page", () => {
    for (const name of [
      "surface-sunken",
      "surface-raised",
      "surface-floating",
      "surface-overlay",
      "sheet",
      "elevated",
      "bubble",
      "fill",
      "pressed",
      "drawer",
      "drawer-page",
      "drawer-field",
      "drawer-selected",
      "secondary-page",
      "secondary-card",
      "glass",
      "menu",
    ]) {
      assert.ok(l(name) >= l("bg"), `${name} is below the page`);
    }
  });

  it("climb canvas, raised, floating and overlay at least 4 L* apart", () => {
    const ladder = ["canvas", "surface-raised", "surface-floating", "surface-overlay"].map(l);
    for (let i = 1; i < ladder.length; i++)
      assert.ok(
        (ladder[i] as number) - (ladder[i - 1] as number) >= 4,
        `step ${i}: ${ladder.join(", ")}`,
      );
  });

  it("sink the recessed layer between the page and a raised surface", () => {
    assert.ok(l("surface-sunken") > l("canvas") && l("surface-sunken") < l("surface-raised"));
  });

  it("float glass above a bubble and a menu above glass", () => {
    assert.ok(l("glass") - l("bubble") >= 3);
    assert.ok(l("menu") - l("glass") >= 3);
  });

  it("set the drawer a step above the page and its selected row a step above the board", () => {
    assert.ok(l("drawer") - l("bg") >= 3);
    assert.ok(l("drawer-selected") - l("drawer") >= 4);
  });
});

describe("the apps' text", () => {
  for (const mode of ["light", "dark"] as const) {
    const colors = nativeColors(tokens, mode, "android");
    for (const [fg, bg, bar] of TEXT_PAIRS) {
      it(`${fg} on ${bg} clears ${bar}:1 in ${mode}`, () => {
        const ratio = pairContrast(colors, fg, bg);
        assert.ok(ratio >= bar, `${ratio.toFixed(2)}:1`);
      });
    }
  }
});

describe("the generated files", () => {
  it("match the token source", async () => {
    const stale: string[] = [];
    for (const [path, content] of await outputs(tokens)) {
      const abs = join(REPO, path);
      if (!existsSync(abs) || readFileSync(abs, "utf8") !== content) stale.push(path);
    }
    assert.deepEqual(stale, [], "Run `pnpm tokens` and commit the result.");
  });
});
