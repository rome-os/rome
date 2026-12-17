import type { AppStartedHook, AppStartedHookDeps } from "@rome-os/app-runtime";
import { copyGithubWebhookSecretToCore } from "../../actions/connector-github-subscribe/index.js";

export function createHook(deps: AppStartedHookDeps): AppStartedHook {
  return {
    async onAppStarted() {
      // Core renews GitHub App watches with its copy of the key, so the copy
      // follows this app's key from the moment the app runs.
      await copyGithubWebhookSecretToCore(deps.appContext);
    },
  };
}
