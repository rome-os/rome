import { expect, it } from "@rstest/core";
import { computerUseAuditFields } from "./audit-fields.js";

const session = "6f9619ff-8b86-d011-b42d-00c04fc964fe";

it("audits an act by its kind, never its input", () => {
  expect(
    computerUseAuditFields("computer.act", {
      session,
      windowId: 1,
      steps: [{ type: "click", element: 1 }],
    }),
  ).toEqual({ operation: "click" });
  expect(
    computerUseAuditFields("computer.act", {
      session,
      windowId: 1,
      steps: [{ type: "type_text", text: "secret words" }],
    }),
  ).toEqual({ operation: "type_text" });
  expect(
    computerUseAuditFields("computer.act", {
      session,
      windowId: 1,
      since: { 1: "private-revision" },
      action: "type_text",
      text: "private",
    }),
  ).toEqual({ operation: "type_text" });
  expect(
    computerUseAuditFields("computer.act", { session, action: "press", element: "e1" }),
  ).toEqual({});
  expect(computerUseAuditFields("computer.refresh", { session })).toEqual({});
});
