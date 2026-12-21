import type { TFunction } from "i18next";
import { MODEL_CATALOG, modelDisplayName } from "@rome/api-types/models";

export const LARGE_MODEL_OPTIONS = [
  { id: "auto", providerId: null, model: null },
  ...MODEL_CATALOG.map(({ id, providerId, modelId }) => ({ id, providerId, model: modelId })),
] as const;

export function modelOptionLabel(
  option: (typeof LARGE_MODEL_OPTIONS)[number],
  autoLabel: string,
): string {
  return option.model === null ? autoLabel : modelDisplayName(option.model);
}

/** Auto's row in a model menu: the model it runs, else the default provider. */
export function autoRowLabel(t: TFunction<"chat">, autoModelName: string | null): string {
  return autoModelName
    ? t("modelSelector.options.autoRuns", { model: autoModelName })
    : t("modelSelector.options.autoFollowsDefault");
}
