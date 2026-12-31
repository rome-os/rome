// Feishu: a Feishu or Lark app the guardian creates or pastes in. Nothing in
// Connections imports it, so leaving it out of the wiring leaves every other
// kind working. Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import { feishuService, type FeishuDeps, feishuMessaging } from "./service.js";

export type { FeishuDeps } from "./service.js";

export function feishu(deps: FeishuDeps): KindMount {
  return { service: feishuService(deps), messaging: feishuMessaging(deps) };
}
