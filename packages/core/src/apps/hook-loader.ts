import type { AgentRunnerInterface, AppLogger, RomeAppContext } from "@rome-os/app-runtime";
import { importModuleWithCacheBuster, resolveModuleEntryPath } from "./actions/module-loader.js";
import type { AppCatalog } from "./catalog.js";
import { type ArtifactRef, isResolvedApp } from "./state.js";
import { createAppLogger } from "../logger.js";
import { createRomeAppContext, type RomeAppRuntimeServices } from "./context.js";

/**
 * Deps handed to every app hook's `createHook(deps)` factory. The lifecycle
 * hooks and turn-middleware declare structurally identical
 * dep shapes (`AgentLifecycleHookDeps` / `TurnMiddlewareHookDeps`), so the
 * import + dep-assembly is shared here and the caller asserts the returned
 * hook's own shape (`onAgentTurnStarted` / `handle` / …).
 */
export interface BaseHookDeps {
  appId: string;
  logger: AppLogger;
  appContext?: RomeAppContext;
  agentRunner?: AgentRunnerInterface;
}

/**
 * Import an app hook artifact and run its `createHook(deps)` factory. Returns
 * the constructed hook as `unknown` — each hook kind asserts the concrete
 * contract it needs. Throws if the module does not export `createHook`.
 */
export async function loadAppHook(
  artifact: ArtifactRef,
  catalog: AppCatalog,
  appRuntimeServices: RomeAppRuntimeServices | undefined,
): Promise<unknown> {
  const entryPath = await resolveModuleEntryPath(artifact.absolutePath);
  const module = await importModuleWithCacheBuster(entryPath);
  if (typeof module.createHook !== "function") {
    throw new Error(
      `Hook "${artifact.publicName}" must export createHook(deps) from ${artifact.absolutePath}`,
    );
  }
  const deps: BaseHookDeps = {
    appId: artifact.ownerId,
    logger: createAppLogger(`app:${artifact.ownerId}:${artifact.publicName}`, artifact.ownerId),
  };
  const agentRunner = appRuntimeServices
    ? (appRuntimeServices.forApp?.(artifact.ownerId) ?? appRuntimeServices).agentRunner
    : undefined;
  if (agentRunner) {
    const catalogRunner: AgentRunnerInterface = agentRunner;
    deps.agentRunner = {
      run: (params) =>
        agentRunner.run({
          ...params,
          initiatedBy: "system",
          actor: undefined,
          resumeRoutineId: undefined,
        }),
      ...(agentRunner.runForked && {
        runForked: (params) => agentRunner.runForked!({ ...params, actor: undefined }),
      }),
      ...(catalogRunner.hasAgent && { hasAgent: catalogRunner.hasAgent.bind(catalogRunner) }),
      ...(catalogRunner.hasAction && { hasAction: catalogRunner.hasAction.bind(catalogRunner) }),
    };
  }
  const app = appRuntimeServices ? catalog.get(artifact.ownerId) : null;
  if (appRuntimeServices && isResolvedApp(app)) {
    deps.appContext = createRomeAppContext(app, appRuntimeServices);
  }
  return module.createHook(deps);
}
