import { describe, expect, it } from "@rstest/core";
import { hostInSearch } from "./service-address";

describe("hostInSearch", () => {
  it.each([
    ["https://mcp.example.com/mcp?key=s3cret", "mcp.example.com"],
    ["http://localhost:3000/mcp", "localhost:3000"],
    ["mcp.example.com/mcp", "mcp.example.com"],
    ["mcp.example.com:8443", "mcp.example.com:8443"],
    ["mcp.example.com", "mcp.example.com"],
  ])("reads %s as an address", (search, host) => {
    expect(hostInSearch(search)).toBe(host);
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
    expect(hostInSearch(search)).toBeNull();
  });
});
