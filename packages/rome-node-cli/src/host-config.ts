import { randomUUID } from "node:crypto";
import { isRecord } from "@rome-os/node-core";
import { readPrivateJsonResult, writePrivateJson } from "@rome-os/node-core/storage";

export const WEB_CONFIG_FILE = "web-config.json";

export interface WebHostSettings {
  cloudUrl: string;
  name: string;
  autoConnect: boolean;
}

export function updateHostConfig(
  path: string,
  changes: Partial<WebHostSettings & { executionEnabled: boolean; computerUseEnabled: boolean }>,
  separateComputerUse = false,
) {
  return writePrivateJson(path, () => {
    const saved = readHostConfig(path);
    const executionEnabled = changes.executionEnabled ?? saved.executionEnabled;
    // Keep the combined off switch for configs that have no separate Computer Use setting.
    const legacyExecutionOff =
      changes.executionEnabled === false && !Object.hasOwn(saved.fields, "computerUseEnabled");
    const computerUseEnabled =
      changes.computerUseEnabled ?? (legacyExecutionOff ? false : saved.computerUseEnabled);
    // A host may see only the last rename in an off/on cycle. The generation ends its old work.
    const executionGeneration =
      (executionEnabled && !saved.executionEnabled) ||
      (computerUseEnabled && !saved.computerUseEnabled)
        ? randomUUID()
        : saved.executionGeneration;
    // Before the switch was split, executionEnabled was also the Computer Use setting.
    const splitSwitch =
      changes.computerUseEnabled !== undefined ||
      (separateComputerUse && changes.executionEnabled !== undefined);
    return {
      ...saved.fields,
      ...changes,
      executionEnabled,
      executionGeneration,
      ...(splitSwitch ? { computerUseEnabled } : {}),
    };
  });
}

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
  const executionEnabled = !problem && fields.executionEnabled !== false;
  return {
    fields,
    executionGeneration:
      typeof fields.executionGeneration === "string" ? fields.executionGeneration : undefined,
    executionEnabled,
    computerUseEnabled:
      !problem &&
      (Object.hasOwn(fields, "computerUseEnabled")
        ? fields.computerUseEnabled === true
        : executionEnabled),
    diagnostic: problem
      ? `Remote execution is off: ${path} (${problem}). To repair the config, run rome-node execution on locally.`
      : null,
  };
}
