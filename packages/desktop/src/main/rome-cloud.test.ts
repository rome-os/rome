import { describe, expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({ app: { isPackaged: true } }));

import { resolveRomeCloudOrigin } from "./rome-cloud";

describe("resolveRomeCloudOrigin", () => {
  it("keeps a packaged build on production whatever the override says", () => {
    expect(resolveRomeCloudOrigin(true, "https://cloud.example.com")).toBe("https://romeos.cc");
  });

  it("points an unpackaged build at the override", () => {
    expect(resolveRomeCloudOrigin(false, " https://staging.example.com ")).toBe(
      "https://staging.example.com",
    );
  });

  it("uses production when the override is unset or blank", () => {
    expect(resolveRomeCloudOrigin(false, undefined)).toBe("https://romeos.cc");
    expect(resolveRomeCloudOrigin(false, "  ")).toBe("https://romeos.cc");
  });
});
