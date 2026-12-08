import { isRecord } from "../actions.js";

export interface WindowOccluder {
  pid: number;
  bundleId?: string;
  app: string;
  layer: number;
  window: number;
  bounds: [number, number, number, number];
}

export function isBounds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(Number.isFinite) &&
    value[2] > 0 &&
    value[3] > 0
  );
}

export function isWindowOccluder(value: unknown): value is WindowOccluder {
  if (!isRecord(value)) return false;
  const integer = (n: unknown, min: number, max: number) =>
    typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
  const text = (s: unknown) => typeof s === "string" && s.length > 0 && !/[\uD800-\uDFFF]/u.test(s);
  return (
    Object.keys(value).every((key) =>
      ["pid", "bundleId", "app", "layer", "window", "bounds"].includes(key),
    ) &&
    integer(value.pid, 1, 0x7fffffff) &&
    integer(value.layer, -0x80000000, 0x7fffffff) &&
    integer(value.window, 1, 0xffffffff) &&
    isBounds(value.bounds) &&
    text(value.app) &&
    (value.bundleId === undefined || text(value.bundleId))
  );
}
