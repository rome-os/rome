import { Hono } from "hono";
import {
  COMMON_MODEL_SELECTIONS,
  MODEL_CATALOG,
  type ModelOptionsResponse,
  canRunProviderModels,
  modelDisplayName,
} from "@rome/api-types/models";
import { accountAllowsModel, runsOnRomeCredits } from "../../agent/index.js";
import type { ApiDeps } from "../deps.js";

/**
 * The selections the guardian's ChatGPT plan does not serve, for a model
 * picker to leave out. Empty while Rome credits run the ChatGPT models, which
 * the plan does not limit.
 */
export function modelsNotInPlan(
  deps: Pick<ApiDeps, "defaultProviders" | "modelAccounts">,
): string[] {
  const account = deps.modelAccounts.read().openai?.account;
  const defaults = deps.defaultProviders;
  // Right after a login the default can still be Rome credits, which no longer run.
  if (!account || (defaults && runsOnRomeCredits(defaults.current(), defaults.signedIn()))) {
    return [];
  }
  return MODEL_CATALOG.filter(
    ({ providerId, modelId }) => providerId === "openai" && !accountAllowsModel(account, modelId),
  ).map(({ id }) => id);
}

export function modelsRoutes(
  deps: Pick<ApiDeps, "defaultProviders" | "modelAccounts" | "nextModel">,
): Hono {
  const app = new Hono();

  app.get("/models", async (c) => {
    await deps.defaultProviders?.ready();
    // Unknown sign-ins hide nothing, as in the dashboard's picker.
    const signedIn = deps.defaultProviders?.signedIn();
    const notInPlan = modelsNotInPlan(deps);
    const autoModel = (await deps.nextModel?.forNewChat()) ?? null;
    return c.json({
      auto: {
        id: "auto",
        model: autoModel,
        modelName: autoModel && modelDisplayName(autoModel),
      },
      models: MODEL_CATALOG.map(({ id, name, providerId }) => ({
        id,
        name,
        provider: providerId,
        common: COMMON_MODEL_SELECTIONS.includes(id),
        available:
          !notInPlan.includes(id) && (!signedIn || canRunProviderModels(providerId, signedIn)),
      })),
    } satisfies ModelOptionsResponse);
  });

  return app;
}
