import { ChatBubble } from "@/components/chat/ChatBubble";
import Markdown from "@/components/chat/ChatMarkdown";

/**
 * What Rome has said so far of its reply on a voice conversation, at the end
 * of the transcript. It grows a sentence at a time, as each one is heard; the
 * stored message takes its place once that has played.
 */
export function VoiceSpokenBubble({ text }: { text: string }) {
  return (
    // The voice says it already: a screen reader reads the message, not this.
    <div data-voice-spoken aria-hidden className="flex flex-col items-start">
      <div className="max-w-[90%]">
        <ChatBubble tone="received">
          {/* Drawn as the message will be, so nothing moves as it takes over. */}
          <Markdown className="min-w-0 text-foreground" compact={false}>
            {text}
          </Markdown>
        </ChatBubble>
      </div>
    </div>
  );
}
