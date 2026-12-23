import type { ChatOutputDto } from "@rome/api-types/chat-outputs";
import { fileKindOf, outputTypeOf } from "@/components/chat/outputs/OutputsPanel";

const OUTPUTS_SHOWN = 5;
const IMAGES_PER_SOURCE = 2;

/**
 * The latest outputs made for a person to open: nothing in memory, nothing
 * that is gone or cannot be opened, and no code, configuration or log. Of the
 * pictures one task chat made, or the chat itself, only the latest two, so a
 * run of screenshots does not fill the list.
 */
export function quickOutputs(outputs: readonly ChatOutputDto[]): ChatOutputDto[] {
  const images = new Map<string | null, number>();
  return outputs
    .filter((output) => {
      if (!isForPeople(output)) return false;
      if (outputTypeOf(output) !== "image") return true;
      const source = output.from?.chatId ?? null;
      const seen = (images.get(source) ?? 0) + 1;
      images.set(source, seen);
      return seen <= IMAGES_PER_SOURCE;
    })
    .slice(0, OUTPUTS_SHOWN);
}

function isForPeople(output: ChatOutputDto): boolean {
  if (output.missing || output.contentUrl === null) return false;
  if ([output.link, ...(output.links ?? [])].some((link) => link?.startsWith("/memory/"))) {
    return false;
  }
  // Text that is no document, table or page: source, configuration, a log, or
  // a file with no extension.
  const type = outputTypeOf(output);
  return (
    type !== "code" &&
    !(type === "file" && fileKindOf(output) === "text") &&
    !output.name.startsWith(".")
  );
}
