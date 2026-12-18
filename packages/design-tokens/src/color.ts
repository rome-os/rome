// Color math for the token generator and its checks. sRGB and OKLab/OKLCH per
// CSS Color 4; contrast per WCAG 2.x. No dependencies.

/** An sRGB color with channels and alpha in 0..1. */
export type Rgba = { r: number; g: number; b: number; a: number };

const clamp = (x: number) => Math.min(1, Math.max(0, x));
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** OKLCH to gamma-encoded sRGB, clipped to the gamut. */
export function oklchToRgb(l: number, c: number, h: number, a = 1): Rgba {
  const hr = (h * Math.PI) / 180;
  const A = c * Math.cos(hr);
  const B = c * Math.sin(hr);
  const l_ = (l + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m_ = (l - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s_ = (l - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const r = 4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_;
  const g = -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_;
  const b = -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_;
  return { r: clamp(fromLinear(r)), g: clamp(fromLinear(g)), b: clamp(fromLinear(b)), a };
}

/** Relative luminance (WCAG). */
function luminance({ r, g, b }: Rgba): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** CIELAB lightness L*, 0 black to 100 white. */
export function lstar(color: Rgba): number {
  const y = luminance(color);
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y;
}

/** WCAG 2.x contrast ratio of two opaque colors. */
export function contrast(x: Rgba, y: Rgba): number {
  const [a, b] = [luminance(x), luminance(y)].sort((p, q) => q - p) as [number, number];
  return (a + 0.05) / (b + 0.05);
}

/** `top` laid over an opaque `bottom`. */
export function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, u: number) => t * top.a + u * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

export const byte = (c: number) => Math.round(clamp(c) * 255);

/** `#rrggbb`, lower case, alpha dropped. */
export function hex({ r, g, b }: Rgba): string {
  return `#${[r, g, b].map((c) => byte(c).toString(16).padStart(2, "0")).join("")}`;
}

/** Parses `#rgb`, `#rrggbb`, `#rrggbbaa` and `oklch(L C H)` with optional `/ alpha`. */
export function parseCss(value: string): Rgba {
  const s = value.trim().toLowerCase();
  let m = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m?.[1]) {
    const n = Number.parseInt(m[1], 16);
    const a = m[2] ? Number.parseInt(m[2], 16) / 255 : 1;
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a };
  }
  m = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  if (m) {
    const [r, g, b] = m.slice(1).map((c) => Number.parseInt(c + c, 16) / 255) as [
      number,
      number,
      number,
    ];
    return { r, g, b, a: 1 };
  }
  m = s.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+))?\s*\)$/);
  if (m) {
    const l = Number(m[1]) / (m[2] ? 100 : 1);
    return oklchToRgb(l, Number(m[3]), Number(m[4]), m[5] ? Number(m[5]) : 1);
  }
  throw new Error(`Unsupported color: ${value}`);
}
