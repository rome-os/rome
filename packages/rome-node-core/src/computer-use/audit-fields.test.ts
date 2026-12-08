import { expect, it } from "@rstest/core";
import { computerUseAuditFields } from "./audit-fields.js";

const actionId = "6F9619FF-8B86-D011-B42D-00C04FC964FF";
const input = { binding: "6f9619ff-8b86-d011-b42d-00c04fc964fe", action: "press", element: "e1" };

it("audits an act by its action id and kind, never its input", () => {
  expect(computerUseAuditFields("computer.act", { actionId, ...input })).toEqual({
    actionId: actionId.toLowerCase(),
    operation: "press",
  });
  expect(
    computerUseAuditFields("computer.act", {
      actionId,
      binding: input.binding,
      action: "type_text",
      text: "secret words",
    }),
  ).toEqual({ actionId: actionId.toLowerCase(), operation: "type_text" });
  expect(computerUseAuditFields("computer.observe", { actionId, ...input })).toEqual({});
});
