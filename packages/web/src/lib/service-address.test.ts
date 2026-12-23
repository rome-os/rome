import { describe, expect, it } from "@rstest/core";
import { isAddress } from "./service-address";

describe("isAddress", () => {
  it.each([
    "https://mcp.example.com/mcp?key=s3cret",
    "http://localhost:3000/mcp",
    "mcp.example.com/mcp",
    "mcp.example.com:8443",
    "mcp.example.com",
  ])("reads %s as an address", (search) => {
    expect(isAddress(search)).toBe(true);
  });

  it.each([
    "",
    "Linear",
    "google docs",
    "v2.0",
    "me@example.com",
    "https://",
    "read a.b file",
  ])("reads “%s” as a name", (search) => {
    expect(isAddress(search)).toBe(false);
  });
});
