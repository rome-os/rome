// The Claude Agent SDK writes every image an MCP tool returns to a file under
// its config dir, `.../tool-results/mcp-<server>-blob-<ms>-<id>.<ext>`, and
// names that file to the model beside the inline image. The name pattern comes
// from the SDK's bundled CLI; re-check it whenever upgrading the SDK.
const SPILLED_IMAGE =
  /\/[^\s"'<>[\]]*\/tool-results\/mcp-[^\s"'<>/[\]]*-blob-\d+-[0-9a-z]+(?:\.[A-Za-z0-9]+)?/g;

/** The SDK image files named anywhere in `value`. */
export function spilledImagePaths(value: unknown): string[] {
  const paths = new Set<string>();
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      for (const match of node.matchAll(SPILLED_IMAGE)) paths.add(match[0]);
    } else if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === "object") {
      Object.values(node).forEach(visit);
    }
  };
  visit(value);
  return [...paths];
}

/** Whether a tool call's input names an SDK image file, as a `Read` of one does. */
export function readsSpilledImage(input: unknown): boolean {
  return spilledImagePaths(input).length > 0;
}

/** What a trace keeps of a result that read an SDK image file. */
export const SPILLED_IMAGE_OMITTED =
  "[tool result omitted: it read an image file the model SDK saved]";
