import { expect, it } from "@rstest/core";
import { isDarkColor, titleBarOverlay, windowChrome } from "./window-chrome";

it("keeps the Mac's inset traffic lights and draws window buttons elsewhere", () => {
  expect(windowChrome("darwin", false)).toEqual({
    frame: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 18 },
  });
  const windows = windowChrome("win32", true);
  expect(windows.titleBarStyle).toBe("hidden");
  expect(windows).not.toHaveProperty("frame");
  expect(windows.titleBarOverlay).toEqual(titleBarOverlay(true));
});

it("draws the buttons over the page with symbols that show on it", () => {
  expect(titleBarOverlay(false)).toEqual({
    color: "#00000000",
    symbolColor: "#000000",
    height: 48,
  });
  expect(titleBarOverlay(true).symbolColor).toBe("#ffffff");
});

it("reads a theme color as dark or light", () => {
  expect(isDarkColor("#f4f3ef")).toBe(false);
  expect(isDarkColor("#ffffff")).toBe(false);
  expect(isDarkColor("#0c0a09")).toBe(true);
  expect(isDarkColor("#1C1917")).toBe(true);
  expect(isDarkColor("#808080")).toBe(false);
  expect(isDarkColor("#0c0a09ff")).toBe(true);
  expect(isDarkColor("red")).toBeNull();
  expect(isDarkColor("")).toBeNull();
});
