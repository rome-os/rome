// What Rome does on a Feishu account: the tools of one
// Feishu or Lark app, for apps through the App SDK.

import { Deferred, Effect } from "effect";
import { callerOf } from "../../built-in-tool.js";
import { followNothing, NoAnswer, type Service } from "../../service-adapter.js";
import { calendarOperations, messagesList } from "./calendar-im.js";
import { dataOperations, scopesList } from "./data-operations.js";
import type { FeishuAppMaterial } from "./descriptor.js";
import { documentOperations } from "./documents.js";
import { addressOf, createFeishuRequest } from "./transport.js";

const tools = [
  scopesList,
  ...documentOperations,
  ...dataOperations,
  ...calendarOperations,
  messagesList,
];

export function feishuWorks(
  requestAs: typeof createFeishuRequest = createFeishuRequest,
): Pick<Service, "tools" | "open"> {
  return {
    tools,
    open({ credential }) {
      const app = credential.material as unknown as FeishuAppMaterial;
      const closed = Deferred.makeUnsafe<never, NoAnswer>();
      return {
        callTool: callerOf(tools, {
          request: requestAs(addressOf(app.domain), app),
          closed: Deferred.await(closed),
        }),
        followEvents: followNothing,
        close: Effect.asVoid(
          Deferred.fail(closed, new NoAnswer({ cause: new Error("the account was closed") })),
        ),
      };
    },
  };
}
