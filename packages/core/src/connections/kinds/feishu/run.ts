// Runs the Feishu connection's Effects for callers outside Effect: the
// connections framework, and the Lark SDK's own callbacks.

import { makeFiberRuntime } from "../../actor/fibers.js";

export const feishuRuntime = makeFiberRuntime();
