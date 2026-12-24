import { Mic, MicOff, Minimize2 } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";
import {
  endCall,
  setCallFolded,
  setCallMuted,
  useVoiceCallSelect,
} from "@/lib/voice-conversation/call";
import { callTime } from "@/lib/voice-conversation/call-time";
import { HangUpIcon } from "./HangUpIcon";
import { RomeMascot } from "./RomeMascot";

/**
 * The call as a card, over the chat, while a voice conversation talks in it:
 * the header's badge grown in place, with the agent, its name, how long the
 * call has run, Mute and End. The badge keeps its place in the header's grid
 * under it, so nothing in the header moves. On a phone the card stands below
 * the header's buttons, which stay in use, and the chat fades out before it.
 */
export function VoiceCallCard({ name, avatar }: { name: ReactNode; avatar?: ReactNode }) {
  const { t } = useTranslation("chat");
  const muted = useVoiceCallSelect((call) => call.muted);
  const asking = useVoiceCallSelect((call) => call.asking);
  const placeRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // It grows out of the badge, wherever the header has it.
  useLayoutEffect(() => {
    const card = cardRef.current;
    const badge = placeRef.current?.getBoundingClientRect();
    if (!card || !badge) return;
    // It scales from the middle of its top edge, which its first frame leaves in place.
    const to = card.getBoundingClientRect();
    card.style.setProperty(
      "--from-x",
      `${badge.left + badge.width / 2 - to.left - to.width / 2}px`,
    );
    card.style.setProperty("--from-y", `${badge.top - to.top}px`);
  }, []);
  const muteLabel = muted ? t("voiceConversation.unmute") : t("voiceConversation.mute");
  return (
    <>
      <div
        ref={placeRef}
        aria-hidden
        className="col-start-2 row-start-1 size-11 justify-self-center"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 -z-5 h-[calc(var(--rome-safe-area-top)+24.5rem)] bg-[linear-gradient(var(--chat-canvas)_91%,transparent)] md:hidden"
      />
      <section
        ref={cardRef}
        data-voice-call-card
        aria-label={t("voiceConversation.start")}
        className="voice-call-card pointer-events-auto absolute left-1/2 z-10 flex h-71 w-66 flex-col items-center overflow-hidden border border-border bg-surface pt-6 [--mascot-screen:var(--surface)] top-[var(--control-header-pt)] max-md:top-[calc(var(--rome-safe-area-top)+3.875rem)]"
      >
        <CallFigure avatar={avatar} className="h-19" />
        <div className="voice-call-card-rest flex w-full flex-1 flex-col items-center">
          <span className="mt-4 max-w-52 truncate text-foreground text-section">{name}</span>
          <span className="mt-1 px-6 text-center text-muted-foreground text-ui">
            {asking ? t("voiceConversation.asking") : <CallLine />}
          </span>
          <div className="mt-5 flex gap-7">
            <RoundButton
              label={muteLabel}
              caption={t("voiceConversation.mute")}
              pressed={muted}
              onClick={() => setCallMuted(!muted)}
              className={
                muted ? "bg-foreground text-background" : "bg-secondary text-secondary-foreground"
              }
            >
              {muted ? <MicOff aria-hidden /> : <Mic aria-hidden />}
            </RoundButton>
            <RoundButton
              label={t("voiceConversation.end")}
              caption={t("voiceConversation.hangUp")}
              onClick={endCall}
              className="bg-destructive text-primary-foreground"
            >
              <HangUpIcon className="!size-6" />
            </RoundButton>
          </div>
          <IconButton
            size="md"
            label={t("voiceConversation.fold")}
            icon={<Minimize2 />}
            data-voice-call-fold
            onClick={() => setCallFolded(true)}
            className="absolute top-2 right-2 rounded-full text-muted-foreground hover:text-foreground"
          />
        </div>
      </section>
    </>
  );
}

function RoundButton({
  label,
  caption,
  pressed,
  onClick,
  className,
  children,
}: {
  label: string;
  caption: string;
  pressed?: boolean;
  onClick: () => void;
  className: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      // Typing goes on: the field keeps its focus.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className="group flex cursor-pointer flex-col items-center gap-1 text-aux text-muted-foreground outline-none"
    >
      <span
        className={cn(
          "flex size-12 items-center justify-center rounded-full outline-2 outline-transparent outline-offset-2 transition group-hover:brightness-95 group-focus-visible:outline-ring/50 group-focus-visible:outline-solid dark:group-hover:brightness-110 [&_svg]:size-5",
          className,
        )}
      >
        {children}
      </span>
      {caption}
    </button>
  );
}

/** The folded call's figure, for the header's badge, which opens the card. */
export function VoiceCallBadge({ avatar }: { avatar?: ReactNode }) {
  const { t } = useTranslation("chat");
  return (
    <button
      type="button"
      aria-label={t("voiceConversation.unfold")}
      title={t("voiceConversation.unfold")}
      onClick={() => setCallFolded(false)}
      className="flex size-full cursor-pointer items-center justify-center rounded-full outline-2 outline-transparent focus-visible:outline-ring/50 focus-visible:outline-solid"
    >
      <CallFigure avatar={avatar} className="h-6.5" />
    </button>
  );
}

/** The folded call's line, in the name's place: how long it has run, or what it waits on. */
export function VoiceCallClock() {
  return (
    <button
      type="button"
      tabIndex={-1}
      onClick={() => setCallFolded(false)}
      className="cursor-pointer truncate font-medium text-aux text-primary-text"
    >
      <CallLine saysMuted />
    </button>
  );
}

/** How long the call has run, or what it waits on. The card's own button says it is muted. */
function CallLine({ saysMuted = false }: { saysMuted?: boolean }) {
  const { t } = useTranslation("chat");
  const muted = useVoiceCallSelect((call) => call.muted);
  const reconnecting = useVoiceCallSelect((call) => call.reconnecting);
  const startedAt = useVoiceCallSelect((call) => call.startedAt);
  const word =
    startedAt === null
      ? "connecting"
      : reconnecting
        ? "reconnecting"
        : saysMuted && muted
          ? "muted"
          : null;
  return (
    <>
      {/* The clock is no news; what the call waits on is. */}
      <span role="status">{word ? t(`voiceConversation.state.${word}`) : null}</span>
      {word === null && startedAt !== null ? <Clock startedAt={startedAt} /> : null}
    </>
  );
}

function Clock({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span data-voice-call-time className="tabular-nums">
      {callTime((now - startedAt) / 1_000)}
    </span>
  );
}

/** The agent on the call. The mascot only blinks, whatever the call does (globals.css). */
function CallFigure({ avatar, className }: { avatar?: ReactNode; className: string }) {
  return (
    <span
      className={cn(
        // No press reaches the mascot, which would squash it.
        "voice-call-figure pointer-events-none flex shrink-0 items-center justify-center",
        avatar && "[&>*]:size-auto [&>*]:h-full [&>*]:max-h-full",
        className,
      )}
    >
      {avatar ?? <RomeMascot className="h-full w-auto" />}
    </span>
  );
}
