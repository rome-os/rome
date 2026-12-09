import { isRecord } from "@rome-os/node-core";
import { readPrivateJsonResult } from "@rome-os/node-core/storage";

export const WEB_CONFIG_FILE = "web-config.json";

export function readHostConfig(path: string) {
  const result = readPrivateJsonResult(path);
  const fields = result.state === "ok" && isRecord(result.value) ? result.value : {};
  let problem: string | null = null;
  if (result.state === "unreadable") problem = result.reason;
  else if (result.state === "ok" && !isRecord(result.value)) problem = "expected a JSON object";
  else if (
    Object.hasOwn(fields, "executionEnabled") &&
    typeof fields.executionEnabled !== "boolean"
  )
    problem = "executionEnabled must be a boolean";
  return {
    fields,
    executionGeneration:
      typeof fields.executionGeneration === "string" ? fields.executionGeneration : undefined,
    executionEnabled: !problem && fields.executionEnabled !== false,
    diagnostic: problem
      ? `Remote execution is off: ${path} (${problem}). Repair the config or turn on Allow remote execution on this machine.`
      : null,
  };
}
