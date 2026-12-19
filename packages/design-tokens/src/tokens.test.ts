import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { nativeColors, pairContrast, TEXT_PAIRS } from "./checks.ts";
import { contrast, lstar, over, type Rgba } from "./color.ts";
import { drift, outputs, PACKAGE } from "./generate.ts";
import { native, type Platform, palette, THEME_IDS, Tokens } from "./tokens.ts";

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

  it("refuses an alpha outside 0 to 1", () => {
    const t = new Tokens({
      x: {
        $type: "color",
        a: {
          $value: { colorSpace: "srgb", components: [0, 0, 0], hex: "#000000" },
          $extensions: { "cc.romeos": { alpha: 30 } },
        },
      },
    });
    assert.throws(() => t.color("x.a"), /alpha/);
    const literal = new Tokens({
      x: {
        $type: "color",
        a: { $value: { colorSpace: "srgb", components: [0, 0, 0], hex: "#000000", alpha: 30 } },
      },
    });
    assert.throws(() => literal.color("x.a"), /alpha/);
  });

  it("refuses a color whose components are not three numbers", () => {
    const t = new Tokens({
      x: { $type: "color", a: { $value: { colorSpace: "oklch", components: [0.5, 0.1] } } },
    });
    assert.throws(() => t.color("x.a"), /three numbers/);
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
      "fill-strong",
      "secondary-fill",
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

  it("raise the picked segment well above its track, a fill over a card", () => {
    const ios = nativeColors(tokens, "dark", "ios");
    const card = ios["secondary-card"] as Rgba;
    const track = over(ios["secondary-fill"] as Rgba, card);
    assert.ok(lstar(ios["segment-thumb"] as Rgba) - lstar(track) >= 4);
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

describe("the apps' marks on a tint", () => {
  // A foreground on a translucent fill, laid over the surface it sits on, not the page.
  const layered: [Platform, string, string, string, number][] = [
    ["android", "destructive-text", "danger-soft", "elevated", 4.5],
    ["ios", "destructive-text", "danger-soft", "elevated", 4.5],
    ["ios", "destructive-text", "danger-soft", "sheet", 4.5],
    ["ios", "primary-text", "fill", "elevated", 3],
    // Android's progress track: `fill-strong` laid over a card, as Theme.kt makes it opaque.
    ["android", "primary-text", "fill-strong", "surface-raised", 3],
  ];
  // A failed task's mark: `destructive-text` at 80% on a task chip, the chip on a bubble.
  for (const mode of ["light", "dark"] as const) {
    for (const os of ["ios", "android"] as const) {
      it(`a failed task mark clears 3:1 on a chip in a bubble in ${mode} on ${os}`, () => {
        const c = nativeColors(tokens, mode, os);
        const chip = over(c["task-chip"] as Rgba, over(c.bubble as Rgba, c.bg as Rgba));
        const mark = over({ ...(c["destructive-text"] as Rgba), a: 0.8 }, chip);
        const ratio = contrast(mark, chip);
        assert.ok(ratio >= 3, `${ratio.toFixed(2)}:1`);
      });
    }
  }
  for (const mode of ["light", "dark"] as const) {
    for (const [os, fg, tint, base, bar] of layered) {
      it(`${fg} on ${tint} over ${base} clears ${bar}:1 in ${mode} on ${os}`, () => {
        const c = nativeColors(tokens, mode, os);
        const back = over(c[tint] as Rgba, c[base] as Rgba);
        const ink = c[fg] as Rgba;
        const ratio = contrast(ink.a < 1 ? over(ink, back) : ink, back);
        assert.ok(ratio >= bar, `${ratio.toFixed(2)}:1`);
      });
    }
  }
});

describe("the native source", () => {
  it("aliases a step unless a literal says why it is off the scale", () => {
    const loose: string[] = [];
    for (const mode of ["light", "dark"]) {
      for (const token of tokens.children(`native.${mode}`)) {
        if (typeof token.value === "string" || token.ext.offScale) continue;
        // Black or white at an alpha is ink, not a hue: shadows and scrims.
        const { r, g, b } = tokens.color(token.path).rgba;
        if ((r === 0 && g === 0 && b === 0) || (r === 1 && g === 1 && b === 1)) continue;
        loose.push(token.path);
      }
    }
    assert.deepEqual(loose, []);
  });

  it("refuses `platforms` set on one half of a native token only", () => {
    const red = { colorSpace: "srgb", components: [1, 0, 0], hex: "#ff0000" };
    const t = new Tokens({
      native: {
        $type: "color",
        light: { x: { $value: red, $extensions: { "cc.romeos": { platforms: ["android"] } } } },
        dark: { x: { $value: red } },
      },
    });
    assert.throws(() => native(t), /platforms/);
  });

  it("refuses an alpha on a palette primitive, which the web would drop", () => {
    const t = new Tokens({
      x: {
        $type: "color",
        neutral: {
          "50": {
            $value: { colorSpace: "srgb", components: [1, 1, 1], hex: "#ffffff" },
            $extensions: { "cc.romeos": { alpha: 0.5 } },
          },
        },
      },
    });
    assert.throws(() => palette(t, "x"), /alpha/);
  });
});

describe("the generated files", () => {
  it("draw the web board from this run's palette, not the file on disk", async () => {
    const tree = structuredClone(tokens.tree) as Record<string, any>;
    tree.ember.neutral["50"].$value = { colorSpace: "srgb", components: [0, 1, 0], hex: "#00ff00" };
    const files = await outputs(new Tokens(tree));
    const page = files.get(
      ".artideck/artifacts/artboard/rome-design-tokens/pages/web-light-chat.html",
    );
    assert.ok(page?.includes("#00ff00"), "the web board kept the palette on disk");
  });

  it("match the token source", async () => {
    assert.deepEqual(await drift(tokens), [], "Run `pnpm tokens` and commit the result.");
  });
});
