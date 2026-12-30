// Checks that no text an agent reads names the `rome-node` command. Agents reach
// a device through its `device:` actions, which name the device, run for the
// team only and tell a true outcome. agent-text.ts says which text it reads. Comments may
// name the command.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { placesInAgentText } from "./agent-text.js";

const COMMAND = /\brome-node\b/i;

/** Its text is for whoever runs Rome, about Rome Node itself. */
const NODE_ITSELF = "packages/core/src/desktops/rome-node-provisioning.ts";

/** Each place under `root` where such a text names the command, one line each. */
export function checkDevicePrompts(root: string): string[] {
  return placesInAgentText(root, (text) => COMMAND.test(text), [NODE_ITSELF]).map(
    (place) =>
      `${place} names the rome-node command in text for an agent. Name the \`device:\` actions instead.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = checkDevicePrompts(join(dirname(fileURLToPath(import.meta.url)), ".."));
  for (const finding of findings) console.error(`  - ${finding}`);
  if (findings.length > 0) process.exitCode = 1;
  else console.log("device-prompts: no text for an agent names the rome-node command");
}
