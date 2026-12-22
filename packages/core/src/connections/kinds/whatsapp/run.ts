// Runs the WhatsApp connection's Effects for callers outside Effect: the
// connections framework, and Baileys' own callbacks.

import { makeFiberRuntime } from "../../actor/fibers.js";

export const whatsappRuntime = makeFiberRuntime();
