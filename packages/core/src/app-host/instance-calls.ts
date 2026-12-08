// What Instance offers apps. An app's action worker runs in its own process,
// and these calls run in the main process, where the instance's credentials
// and the upgrade countdown live.

import type { ImageGenerationProvider } from "@rome-os/app-runtime";
import { z } from "zod";
import { feedbackSendSchema, type FeedbackService } from "../instance/feedback-client.js";
import { parseWorkerCallParams } from "../lib/worker-call-params.js";
import type { CloudProfileService } from "../instance/cloud-profile.js";
import type { SystemUpgradeChecker } from "../instance/system-upgrade/service.js";

const RomeCreditsImageParams = z.object({
  prompt: z.string().min(1),
  inputImagePaths: z.array(z.string().min(1)).optional(),
});

export interface InstanceWorkerCallsDeps {
  /** Runs where the upgrade countdown it opens lives. */
  systemUpgrade: SystemUpgradeChecker;
  feedback: FeedbackService;
  /** What `system:get_guardian_cloud_profile` reads from Rome Cloud. */
  cloudProfile: CloudProfileService;
  /** Asks Rome Cloud for an image paid from Rome credits, as the instance. */
  romeCreditsImages: Pick<ImageGenerationProvider, "generate">;
}

/** The instance calls an app's worker makes, keyed by method name. */
export function instanceWorkerCalls(
  deps: InstanceWorkerCallsDeps,
): Record<string, (params: unknown) => Promise<unknown>> {
  return {
    "system.upgrade.checkAndOffer": () => deps.systemUpgrade.checkAndOffer(),
    "feedback.send": async (params) =>
      deps.feedback.send(parseWorkerCallParams("feedback.send", feedbackSendSchema, params)),
    "cloudProfile.get": () => deps.cloudProfile.get(),
    "romeCredits.generateImage": async (params) =>
      deps.romeCreditsImages.generate(
        parseWorkerCallParams("romeCredits.generateImage", RomeCreditsImageParams, params),
      ),
  };
}
