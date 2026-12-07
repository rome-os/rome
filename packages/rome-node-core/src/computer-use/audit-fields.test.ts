import { expect, it } from "@rstest/core";
import { computerUseAuditFields } from "./audit-fields.js";

const actionId = "6F9619FF-8B86-D011-B42D-00C04FC964FF";
const lease = { chat: "chat-1", turn: "turn-1", message: "message-1", mark: "" };
const input = { binding: "6f9619ff-8b86-d011-b42d-00c04fc964fe", action: "press", element: "e1" };

it("keeps an act's action ID and kind and nothing else", () => {
  expect(
    computerUseAuditFields("computer.act", { protocol: 2, lease, actionId, ...input }),
  ).toEqual({ actionId: actionId.toLowerCase(), operation: "press" });
  expect(
    computerUseAuditFields("computer.act", {
      protocol: 2,
      lease,
      actionId,
      binding: input.binding,
      action: "type_text",
      text: "secret",
    }),
  ).toEqual({ actionId: actionId.toLowerCase(), operation: "type_text" });
  expect(computerUseAuditFields("computer.bind", { protocol: 2, lease, window: 1 })).toEqual({});
});
