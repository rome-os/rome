// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { claimAutoStart, clearSignedOut, markSignedOut } from "./login-autostart";

beforeEach(() => window.localStorage.clear());
afterEach(() => rs.restoreAllMocks());

describe("claimAutoStart", () => {
  it("starts once, then waits before starting again", () => {
    expect(claimAutoStart(1_000_000)).toBe(true);
    // Back from a failed trip, or from Rome Cloud's own sign-in page.
    expect(claimAutoStart(1_030_000)).toBe(false);
    expect(claimAutoStart(1_000_000 + 2 * 60_000)).toBe(true);
  });

  it("waits for the click after a sign-out, until the person signs in by hand", () => {
    markSignedOut();
    expect(claimAutoStart()).toBe(false);
    clearSignedOut();
    expect(claimAutoStart()).toBe(true);
  });

  it("does not start when the claim cannot be stored", () => {
    rs.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(claimAutoStart()).toBe(false);
  });
});
