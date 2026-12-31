import { Effect } from "effect";
import { romeCloudUnavailableReason } from "../oauth/rome-cloud-oauth.js";
import type { SetupFn } from "./types.js";

/** The setup of a kind Rome Cloud connects. On a Rome not linked to Rome Cloud
 *  it fails with the reason before `setup` starts. */
export function throughRomeCloud(setup: SetupFn): SetupFn {
  return (interact, ctx) =>
    Effect.suspend(() => {
      const unavailable = romeCloudUnavailableReason();
      return unavailable ? Effect.fail(new Error(unavailable)) : setup(interact, ctx);
    });
}
