import { basename } from "node:path";
import { actionExecutionContext } from "../apps/actions/context.js";
import type { ActionRegistry } from "../apps/actions/types.js";
import { getConfiguredInstanceOrigin } from "../instance/rome-cloud-origin.js";
import { WEBCHAT_CHANNEL } from "../webchat/dashboard-account.js";
import { AssetSourceError, AssetTooLargeError, storeAssetFromPath } from "./store.js";

// What `GET /api/assets/:name` shows inline and an `<img>` can draw.
const PICTURE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]);

/**
 * Where a stored asset opens from the chat that asked: its path on the
 * dashboard, and the dashboard's public address in a chat on a connection,
 * where a path opens nowhere.
 */
function assetUrlHere(path: string): string {
  const channel = actionExecutionContext.getStore()?.channelContext?.channel;
  if (!channel || channel === WEBCHAT_CHANNEL) return path;
  const origin = getConfiguredInstanceOrigin();
  return origin ? `${origin}${path}` : path;
}

function escapeMarkdownLabel(label: string): string {
  return label.replace(/[\\[\]]/g, "\\$&");
}

/**
 * Registers `core:show_file`: copies a local file into the asset store and
 * returns the Markdown that shows it in a dashboard chat.
 */
export function registerShowFileAction(actions: Pick<ActionRegistry, "register">): void {
  actions.register({
    config: {
      name: "core:show_file",
      type: "system",
      description:
        "Copy a local file into the chat and get Markdown that shows it. Use it for every picture, video or file you show in a dashboard chat. On other channels send the file with system:send_message attachments.",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          description:
            "Absolute local path of a file under the projects or memory folder (up to 100 MB).",
        },
      },
      additionalProperties: false,
    },
    execute: async (args) => {
      if (typeof args.path !== "string" || !args.path.trim()) {
        return { status: "error", error: "Path must be an absolute path" };
      }
      try {
        const stored = await storeAssetFromPath(args.path);
        const url = assetUrlHere(stored.url);
        const label = escapeMarkdownLabel(basename(args.path));
        const extension = stored.fileName.split(".").pop() ?? "";
        const markdown = PICTURE_EXTENSIONS.has(extension)
          ? `![${label}](${url})`
          : `[${label}](${url})`;
        // `source` names the file the copy came from once its links are
        // resolved, which the chat's outputs record (chats/outputs).
        return { status: "ok", data: { url, markdown, source: stored.sourcePath } };
      } catch (error) {
        if (error instanceof AssetSourceError || error instanceof AssetTooLargeError) {
          return { status: "error", error: error.message };
        }
        const reason = error instanceof Error ? error.message : String(error);
        return { status: "error", error: `Could not show the file: ${reason}` };
      }
    },
  });
}
