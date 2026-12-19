// Reads the DTCG sources in `tokens/` into one resolved token list.
//
// Supported from the format (2025.10): groups, `$type` inheritance, `$value`,
// `$description`, curly-brace aliases, group `$extends`, and color values in the
// `srgb` and `oklch` spaces. Rome's own fields live under `$extensions["cc.romeos"]`.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { oklchToRgb, type Rgba } from "./color.ts";

const VENDOR = "cc.romeos";

/** Rome's extension fields on a token. */
type RomeExtension = {
  /** Opacity laid on an aliased color, 0..1. */
  alpha?: number;
  /** Why a native color is a literal rather than a step of the Ember palette. */
  offScale?: string;
  /** The apps that read the token; both when absent. */
  platforms?: Platform[];
};

export type Platform = "ios" | "android";

type Group = { [key: string]: unknown };

/** A DTCG color value as the sources write it. */
type ColorValue =
  | { colorSpace: "srgb"; components: [number, number, number]; hex: string; alpha?: number }
  | { colorSpace: "oklch"; components: [number, number, number]; alpha?: number };

export type Token = {
  /** Dotted path, such as `ember.neutral.50`. */
  path: string;
  type: string;
  value: unknown;
  description?: string;
  ext: RomeExtension;
};

/** A color with its alias chain resolved. */
export type ResolvedColor = {
  rgba: Rgba;
  /** The CSS the palette emits: the source's own `#hex` or `oklch(...)`. */
  css: string;
  /** The last token the alias chain reached, such as `ember.neutral.50`. */
  source: string;
  /** Opacity from the token's own extension, or 1. */
  alpha: number;
};

const isGroup = (v: unknown): v is Group =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** Every `*.tokens.json` under `dir`, merged into one tree. */
function readTree(dir: string): Group {
  const tree: Group = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".tokens.json")) {
        const file = JSON.parse(readFileSync(path, "utf8")) as Group;
        for (const [key, value] of Object.entries(file)) {
          if (key in tree) throw new Error(`${path}: top-level group "${key}" is declared twice`);
          tree[key] = value;
        }
      }
    }
  };
  walk(dir);
  return tree;
}

const refOf = (v: unknown) =>
  typeof v === "string" && /^\{[a-z0-9.-]+\}$/.test(v) ? v.slice(1, -1) : undefined;

function lookup(tree: Group, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((node, key) => (isGroup(node) ? node[key] : undefined), tree);
}

/** A group with its `$extends` chain applied: the base's entries in their order, then the group's own. */
function extended(tree: Group, group: Group, seen: string[] = []): Group {
  const base = refOf(group.$extends);
  if (group.$extends !== undefined && !base)
    throw new Error(`Malformed $extends: ${String(group.$extends)}`);
  if (!base) return group;
  if (seen.includes(base)) throw new Error(`$extends cycle: ${[...seen, base].join(" → ")}`);
  const target = lookup(tree, base);
  if (!isGroup(target) || "$value" in target)
    throw new Error(`$extends target is not a group: ${base}`);
  const merged: Group = { ...extended(tree, target, [...seen, base]) };
  for (const [key, value] of Object.entries(group)) if (key !== "$extends") merged[key] = value;
  return merged;
}

/** Flattens the tree into tokens, in source order. */
function flatten(tree: Group): Token[] {
  const out: Token[] = [];
  const walk = (node: Group, path: string[], inherited?: string) => {
    const group = extended(tree, node);
    const type = (group.$type as string | undefined) ?? inherited;
    for (const [key, child] of Object.entries(group)) {
      if (key.startsWith("$")) continue;
      const at = [...path, key];
      if (!NAME.test(key)) throw new Error(`Invalid token name: ${at.join(".")}`);
      if (!isGroup(child)) throw new Error(`Not a token or group: ${at.join(".")}`);
      if (!("$value" in child)) {
        walk(child, at, type);
        continue;
      }
      const tokenType = (child.$type as string | undefined) ?? type;
      if (!tokenType) throw new Error(`No $type for ${at.join(".")}`);
      const ext =
        isGroup(child.$extensions) && isGroup(child.$extensions[VENDOR])
          ? (child.$extensions[VENDOR] as RomeExtension)
          : {};
      out.push({
        path: at.join("."),
        type: tokenType,
        value: child.$value,
        description: child.$description as string | undefined,
        ext,
      });
    }
  };
  walk(tree, []);
  return out;
}

const fmt = (n: number) => String(n);

function literal(path: string, value: unknown): { rgba: Rgba; css: string } {
  if (!isGroup(value)) throw new Error(`${path}: a color must be an object or an alias`);
  const v = value as ColorValue;
  if (
    !Array.isArray(v.components) ||
    v.components.length !== 3 ||
    !v.components.every((x) => typeof x === "number" && Number.isFinite(x))
  )
    throw new Error(`${path}: components must be three numbers`);
  const alpha = v.alpha ?? 1;
  if (typeof alpha !== "number" || !(alpha >= 0 && alpha <= 1))
    throw new Error(`${path} has alpha ${String(alpha)}; an alpha runs from 0 to 1`);
  if (v.colorSpace === "srgb") {
    if (!/^#[0-9a-f]{6}$/.test(v.hex)) throw new Error(`${path}: hex must be lower-case #rrggbb`);
    const n = Number.parseInt(v.hex.slice(1), 16);
    const bytes = [n >> 16, (n >> 8) & 255, n & 255];
    v.components.forEach((c, i) => {
      if (Math.abs(c * 255 - (bytes[i] as number)) > 0.05)
        throw new Error(`${path}: components disagree with ${v.hex}`);
    });
    return {
      rgba: { r: bytes[0]! / 255, g: bytes[1]! / 255, b: bytes[2]! / 255, a: alpha },
      css: v.hex,
    };
  }
  if (v.colorSpace === "oklch") {
    const [l, c, h] = v.components;
    return { rgba: oklchToRgb(l, c, h, alpha), css: `oklch(${fmt(l)} ${fmt(c)} ${fmt(h)})` };
  }
  throw new Error(`${path}: unsupported color space`);
}

/** The resolved token set. */
export class Tokens {
  readonly list: Token[];
  readonly byPath: Map<string, Token>;

  readonly tree: Group;

  constructor(tree: Group) {
    this.tree = tree;
    this.list = flatten(tree);
    this.byPath = new Map(this.list.map((t) => [t.path, t]));
  }

  static read(dir: string): Tokens {
    return new Tokens(readTree(dir));
  }

  get(path: string): Token {
    const token = this.byPath.get(path);
    if (!token) throw new Error(`No token ${path}`);
    return token;
  }

  /** The color a token resolves to, following aliases. The token's own `alpha` applies on top. */
  color(path: string, seen: string[] = []): ResolvedColor {
    const token = this.get(path);
    if (token.type !== "color") throw new Error(`${path} is not a color`);
    if (seen.includes(path)) throw new Error(`Alias cycle: ${[...seen, path].join(" → ")}`);
    const ref = refOf(token.value);
    const own = token.ext.alpha ?? 1;
    if (typeof own !== "number" || !(own >= 0 && own <= 1))
      throw new Error(`${path} has alpha ${String(own)}; an alpha runs from 0 to 1`);
    if (ref) {
      const target = this.color(ref, [...seen, path]);
      const alpha = target.alpha * own;
      return { ...target, rgba: { ...target.rgba, a: alpha }, alpha };
    }
    const { rgba, css } = literal(path, token.value);
    const alpha = rgba.a * own;
    return { rgba: { ...rgba, a: alpha }, css, source: path, alpha };
  }

  /** The tokens directly under a group path, in order. */
  children(group: string): Token[] {
    const prefix = `${group}.`;
    return this.list.filter(
      (t) => t.path.startsWith(prefix) && !t.path.slice(prefix.length).includes("."),
    );
  }

  /** The names of the groups directly under `group`, in order. */
  groups(group: string): string[] {
    const node = lookup(this.tree, group);
    if (!isGroup(node)) throw new Error(`No group ${group}`);
    return Object.keys(extended(this.tree, node)).filter((k) => !k.startsWith("$"));
  }
}

/** Theme ids, in the order `themes/` lists them for the web picker. */
export const THEME_IDS = ["ember", "ash", "slate", "sky", "mint", "lavender", "blossom"] as const;

/** One theme's palette as the web emits it: `neutral-50` → CSS literal, in scale order. */
export function palette(tokens: Tokens, theme: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ramp of tokens.groups(theme)) {
    for (const token of tokens.children(`${theme}.${ramp}`)) {
      const color = tokens.color(token.path);
      // The web emits a primitive as its opaque literal, so an alpha would reach
      // the apps and not the web.
      if (color.alpha !== 1)
        throw new Error(`${token.path} carries an alpha; palette primitives are opaque`);
      out[`${ramp}-${token.path.split(".").at(-1)}`] = color.css;
    }
  }
  return out;
}

/** A native color in one appearance. */
export type NativeColor = { name: string; color: ResolvedColor; token: Token };

/** The native set for each appearance, keyed by token name, with matching keys checked. */
export function native(
  tokens: Tokens,
  platform?: Platform,
): { light: NativeColor[]; dark: NativeColor[] } {
  const pick = (mode: "light" | "dark") =>
    tokens.children(`native.${mode}`).map((token) => ({
      name: token.path.split(".").at(-1) as string,
      color: tokens.color(token.path),
      token,
    }));
  const light = pick("light");
  const dark = pick("dark");
  const names = (xs: NativeColor[]) => xs.map((x) => x.name).join(",");
  if (names(light) !== names(dark))
    throw new Error("native.light and native.dark must list the same tokens in the same order");
  for (const [i, l] of light.entries()) {
    const d = dark[i] as NativeColor;
    for (const key of ["platforms"] as const) {
      const a = l.token.ext[key];
      const b = d.token.ext[key];
      // An absent restriction means every app, so a half that drops it differs too.
      if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`native.dark.${d.name} sets ${key} differently from native.light`);
    }
  }
  const keep = (_: NativeColor, i: number) => {
    const platforms = light[i]?.token.ext.platforms;
    return !platform || !platforms || platforms.includes(platform);
  };
  return { light: light.filter(keep), dark: dark.filter(keep) };
}
