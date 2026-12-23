import { expect, it } from "@rstest/core";
import { withForwardedApprovalId } from "../approved-send.js";
import { Connectors } from "./connectors.js";

it("a call whose card changes while its approval is claimed is asked about again", async () => {
  let address = "old@acme.example";
  let ran = 0;
  let claiming = () => {};
  const connectors = new Connectors({
    accounts: {
      all: () => [
        {
          connectionId: "c1",
          kind: "mail",
          platform: "mail",
          service: "Mail",
          account: address,
          accountId: "a1",
          scopes: [],
          tools: [
            {
              name: "send",
              inputSchema: { type: "object" },
              rome: {
                approval: {
                  card: (_args, account) => ({ title: "Send", summary: `From ${account}` }),
                  untouched: "Nothing was sent.",
                },
              },
            },
          ],
          callTool: async () => {
            ran++;
            return { content: [] };
          },
        },
      ],
      kindOn: () => undefined,
      renamed: () => undefined,
    },
    names: { all: () => new Map([["c1", "mail"]]), platformOf: () => "mail" },
    claimApproval: async () => {
      claiming();
      return true;
    },
    offersCard: () => false,
  });
  const send = () =>
    withForwardedApprovalId("approval-1", () =>
      connectors.get("mail:send")!.execute({}, {} as never),
    );
  expect(await send()).toMatchObject({ status: "ok" });
  // Another send learns the account's real address at that moment.
  claiming = () => (address = "new@acme.example");
  expect(await send()).toMatchObject({
    status: "error",
    error: expect.stringMatching(/no longer covers it.*Nothing was sent/),
  });
  expect(ran).toBe(1);
});
