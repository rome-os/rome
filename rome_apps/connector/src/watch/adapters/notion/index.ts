import { composioWait } from "../../shared/composio.js";
import type { ComposioTriggerSpec } from "../../types.js";

const notion = (slug: string, unscoped: string[]): ComposioTriggerSpec => ({
  toolkit: "notion",
  slug,
  config: {},
  unscoped,
});
export const NOTION_COMMENT_CREATED = notion("NOTION_COMMENT_CREATED", ["page_id"]);
export const NOTION_PAGE_CONTENT_UPDATED = notion("NOTION_PAGE_CONTENT_UPDATED", [
  "data_source_id",
  "page_id",
  "parent_page_id",
]);
export const NOTION_PAGE_PROPERTIES_UPDATED = notion("NOTION_PAGE_PROPERTIES_UPDATED", [
  "data_source_id",
  "page_id",
  "parent_page_id",
]);
export const NOTION_PAGE_CREATED = notion("NOTION_PAGE_CREATED", [
  "data_source_id",
  "parent_page_id",
]);

export const notionAdapter = composioWait({ toolkit: "notion", label: "Notion" }, [
  NOTION_COMMENT_CREATED,
  NOTION_PAGE_CONTENT_UPDATED,
  NOTION_PAGE_PROPERTIES_UPDATED,
  NOTION_PAGE_CREATED,
]);
