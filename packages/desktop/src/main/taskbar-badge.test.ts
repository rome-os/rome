import { expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({ nativeImage: {} }));

import { dotBitmap } from "./taskbar-badge";

it("draws a red dot, opaque in the middle and clear around it", () => {
  const size = 16;
  const pixels = dotBitmap(size);
  expect(pixels).toHaveLength(size * size * 4);
  const pixel = (x: number, y: number) => [
    ...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4),
  ];
  // BGRA: the dashboard's unread red, fully opaque.
  expect(pixel(8, 8)).toEqual([0x10, 0x00, 0xe8, 255]);
  expect(pixel(0, 0)).toEqual([0, 0, 0, 0]);
  expect(pixel(15, 15)).toEqual([0, 0, 0, 0]);
  expect(pixel(1, 8)).toEqual([0, 0, 0, 0]);
  // The edge is partly covered, and premultiplied.
  const [b, , r, a] = pixel(3, 8) as [number, number, number, number];
  expect(a).toBeGreaterThan(0);
  expect(a).toBeLessThan(255);
  expect(r).toBeLessThanOrEqual(a);
  expect(b).toBeLessThanOrEqual(a);
});
