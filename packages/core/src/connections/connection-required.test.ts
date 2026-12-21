import { describe, expect, it } from "@rstest/core";
import { connectionRequiredError, parseConnectionRequired } from "./connection-required.js";

describe("connection_required", () => {
  it("keeps the action's own code first, for the callers that match on it", () => {
    const error = connectionRequiredError("gmail_not_connected", {
      kind: "google",
      service: "Gmail",
      state: "not_connected",
      connect: "connect_service",
    });
    expect(error).toMatch(/^gmail_not_connected: connection_required \{/);
    expect(error).toContain('Call the connect_service tool with {"kind":"google"}');
  });

  it("reads back what it carries, whatever the action adds after it", () => {
    const required = {
      kind: "microsoft",
      service: "Outlook",
      state: "broken",
      connect: "settings",
    } as const;
    const error = connectionRequiredError(
      "outlook_connection_broken",
      required,
      "Nothing was sent.",
    );
    expect(error).toContain("Ask the guardian to reconnect Outlook in Settings → Connections.");
    expect(error.endsWith("Nothing was sent.")).toBe(true);
    expect(parseConnectionRequired(error)).toEqual(required);
  });

  it("reads the Connector's form for a toolkit", () => {
    expect(
      parseConnectionRequired(
        'composio_not_connected: connection_required {"kind":"linear","service":"linear","state":"not_connected","connect":"connector_connect"} Toolkit "linear" is not connected.',
      ),
    ).toEqual({
      kind: "linear",
      service: "linear",
      state: "not_connected",
      connect: "connector_connect",
    });
  });

  it("reads nothing from an error that carries none, or a malformed one", () => {
    expect(parseConnectionRequired("gmail_not_connected: Gmail is not connected.")).toBeNull();
    expect(parseConnectionRequired('x: connection_required {"kind":"google"}')).toBeNull();
    expect(parseConnectionRequired("x: connection_required {oops")).toBeNull();
    expect(parseConnectionRequired(undefined)).toBeNull();
  });
});
