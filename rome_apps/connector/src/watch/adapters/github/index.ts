// GitHub still supplies raw events to routines and defer. Following has retired it.
import type { WaitAdapter } from "../../types.js";
import { ensureGithubWait, GITHUB_EVENT_PREFIX } from "./ensure.js";

export const githubAdapter: WaitAdapter = {
  source: "github",
  catalog: { label: "GitHub" },
  events: [`${GITHUB_EVENT_PREFIX}*`],
  ensureEvent: (env, input) => ensureGithubWait(env.app, input),
};
