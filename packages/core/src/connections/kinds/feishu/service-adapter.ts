// The adapter of Feishu (service-adapter.ts at the Connections root): the tools of one
// Feishu or Lark app, for apps through the App SDK.

import { Deferred, Effect } from "effect";
import { callerOf } from "../../built-in-tool.js";
import { followNothing, NoAnswer, type ServiceAdapter } from "../../service-adapter.js";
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

export function feishuServiceAdapter(
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
  requestAs: typeof createFeishuRequest = createFeishuRequest,
): ServiceAdapter {
  return {
    ...access,
    tools: () => tools,
    events: () => [],
    createClient(address, { material }) {
      const app = material as unknown as FeishuAppMaterial;
      const closed = Deferred.makeUnsafe<never, NoAnswer>();
      return {
        callTool: callerOf(tools, {
          request: requestAs(
            // A profile from before Rome stored the domain gives no sure address.
            app.domain ? addressOf(app.domain) : address,
            app,
          ),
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
