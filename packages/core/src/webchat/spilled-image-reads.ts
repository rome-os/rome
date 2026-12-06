import { readsSpilledImage, SPILLED_IMAGE_OMITTED } from "../agent/index.js";

/** How many turns' calls are kept at most, for turns that never sent their end. */
const REMEMBERED_TRACES = 256;

/**
 * The calls of each trace that read an image file the model SDK saved, such
 * as a `Read` of a Computer Use screenshot, until their turn ends. A result
 * arrives in a later stretch than its call, so the call is matched here.
 */
export class SpilledImageReads {
  private byTrace = new Map<string, Set<string>>();

  /**
   * Trace `messageId`'s stretch `blocks`, with the result of every call that
   * read such a file replaced by a note. The file may hold a screenshot, and
   * a trace outlives the turn.
   */
  redact<T>(messageId: string, blocks: readonly T[]): T[] {
    let calls = this.byTrace.get(messageId);
    const redacted = blocks.map((block) => {
      const fields = block as {
        type?: unknown;
        id?: unknown;
        input?: unknown;
        toolUseId?: unknown;
      };
      if (fields?.type === "tool_use" && typeof fields.id === "string") {
        if (!readsSpilledImage(fields.input)) return block;
        if (!calls) {
          calls = new Set();
          this.byTrace.set(messageId, calls);
          if (this.byTrace.size > REMEMBERED_TRACES) {
            const oldest = this.byTrace.keys().next().value;
            if (oldest !== undefined) this.byTrace.delete(oldest);
          }
        }
        calls.add(fields.id);
        return block;
      }
      if (
        fields?.type === "tool_result" &&
        typeof fields.toolUseId === "string" &&
        calls?.has(fields.toolUseId)
      ) {
        return { ...block, output: SPILLED_IMAGE_OMITTED };
      }
      return block;
    });
    if (blocks.some((block) => (block as { type?: unknown } | null)?.type === "turn_end")) {
      this.byTrace.delete(messageId);
    }
    return redacted;
  }
}
