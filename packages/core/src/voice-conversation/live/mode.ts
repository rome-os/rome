import type { SettingsRepository } from "../../db/repositories/settings.js";

export const CALL_MODES = "voiceMode.omnioCallers";
const callers = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

export async function usesOmnio(settings: Pick<SettingsRepository, "get">, owner: string) {
  return callers(await settings.get(CALL_MODES)).includes(owner);
}

export function setOmnio(
  settings: Pick<SettingsRepository, "update">,
  owner: string,
  enabled: boolean,
) {
  // Two people can change their choices at the same time.
  settings.update(CALL_MODES, (stored) => {
    const others = callers(stored).filter((key) => key !== owner);
    return enabled ? [...others, owner] : others;
  });
}
