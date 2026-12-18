import { composioWait } from "../../shared/composio.js";
import type { ComposioTriggerSpec } from "../../types.js";

const linear = (slug: string): ComposioTriggerSpec => ({
  toolkit: "linear",
  slug,
  config: {},
  unscoped: ["team_id"],
});
export const LINEAR_ISSUE_CREATED = linear("LINEAR_PUBLIC_TEAM_ISSUE_CREATED");
export const LINEAR_ISSUE_UPDATED = linear("LINEAR_PUBLIC_TEAM_ISSUE_PROPERTIES_UPDATED");
export const LINEAR_COMMENT_CREATED = linear("LINEAR_PUBLIC_TEAM_COMMENT_CREATED");

export const linearAdapter = composioWait({ toolkit: "linear", label: "Linear" }, [
  LINEAR_ISSUE_CREATED,
  LINEAR_ISSUE_UPDATED,
  LINEAR_COMMENT_CREATED,
]);
