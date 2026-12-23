// Feishu as a service (service.ts at the Connections root): the tools of one
// Feishu or Lark app, for apps through the App SDK.

import { Deferred, Effect } from "effect";
import { callerOf } from "../../built-in-tool.js";
import { NoAnswer, type Service } from "../../service.js";
import { calendarOperations, messagesList } from "./calendar-im.js";
import { dataOperations, scopesList } from "./data-operations.js";
import type { FeishuAppMaterial } from "./descriptor.js";
import { documentOperations } from "./documents.js";
import { createFeishuRequest } from "./transport.js";

const tools = [
  scopesList,
  ...documentOperations,
  ...dataOperations,
  ...calendarOperations,
  messagesList,
];

export function feishuService(
  signIn: Pick<Service, "connect" | "renew">,
  requestAs: typeof createFeishuRequest = createFeishuRequest,
): Service {
  return {
    ...signIn,
    tools: () => tools,
    events: [],
    open(_account, { material }) {
      const closed = Deferred.makeUnsafe<never, NoAnswer>();
      return {
        callTool: callerOf(tools, {
          request: requestAs(material as unknown as FeishuAppMaterial),
          closed: Deferred.await(closed),
        }),
        close: Effect.asVoid(
          Deferred.fail(closed, new NoAnswer({ cause: new Error("the account was closed") })),
        ),
      };
    },
  };
}
