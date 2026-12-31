// Feishu: a Feishu or Lark app the guardian creates or pastes in. Nothing in
// Connections imports it, so leaving it out of the wiring leaves every other
// kind working. Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import {
  createFeishuDescriptor,
  type FeishuDescriptorDeps,
  feishuMessaging,
} from "./descriptor.js";

export type { FeishuDescriptorDeps } from "./descriptor.js";

export function feishu(deps: FeishuDescriptorDeps): KindMount {
  return { descriptor: createFeishuDescriptor(deps), messaging: feishuMessaging(deps) };
}
