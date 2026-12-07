import { describe, expect, it } from "@rstest/core";
import { refusesRemoteDebugging } from "./remote-debugging";

const switches =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

describe("refusesRemoteDebugging", () => {
  it("refuses a packaged build launched with a debugging port", () => {
    expect(refusesRemoteDebugging(true, switches("remote-debugging-port"))).toBe(true);
  });

  it("refuses a packaged build launched with a debugging pipe", () => {
    expect(refusesRemoteDebugging(true, switches("remote-debugging-pipe"))).toBe(true);
  });

  it("lets a packaged build start without them", () => {
    expect(refusesRemoteDebugging(true, switches("app-shim-launch"))).toBe(false);
  });

  it("leaves development builds able to debug", () => {
    expect(refusesRemoteDebugging(false, switches("remote-debugging-port"))).toBe(false);
  });
});
