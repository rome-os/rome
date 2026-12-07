import { expect, it } from "@rstest/core";
import { computerUseAction, computerUseAuditFields } from "./audit-fields.js";

const actionId = "6F9619FF-8B86-D011-B42D-00C04FC964FF";
const input = { binding: "6f9619ff-8b86-d011-b42d-00c04fc964fe", action: "press", element: "e1" };

it("names a connection-pinned operation by its plain name", () => {
  expect(computerUseAction("computer.scoped.act")).toBe("computer.act");
  expect(computerUseAction("computer.status")).toBe("computer.status");
  expect(computerUseAction("exec")).toBe("exec");
});

it("audits a scoped act like a plain one and drops its credentials", () => {
  const plain = computerUseAuditFields("computer.act", { actionId, ...input });
  expect(plain).toEqual({ actionId: actionId.toLowerCase(), operation: "press" });
  const scoped = computerUseAuditFields("computer.scoped.act", {
    actionId,
    connectionId: "connection",
    scope: { scopeId: "chat:1" },
    grantToken: "grant-secret",
    ...input,
  });
  expect(scoped).toEqual(plain);
  expect(JSON.stringify(scoped)).not.toContain("grant-secret");
});
