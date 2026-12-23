import { Hono } from "hono";
import {
  COMMON_MODEL_SELECTIONS,
  MODEL_CATALOG,
  type ModelOptionsResponse,
  canRunProviderModels,
  modelDisplayName,
} from "@rome/api-types/models";
import type { ApiDeps } from "../deps.js";

export function modelsRoutes(deps: Pick<ApiDeps, "defaultProviders" | "nextModel">): Hono {
  const app = new Hono();

  app.get("/models", async (c) => {
    await deps.defaultProviders?.ready();
    // Unknown sign-ins hide nothing, as in the dashboard's picker.
    const signedIn = deps.defaultProviders?.signedIn();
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
        available: !signedIn || canRunProviderModels(providerId, signedIn),
      })),
    } satisfies ModelOptionsResponse);
  });

  return app;
}
