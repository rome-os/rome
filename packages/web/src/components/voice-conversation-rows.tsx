import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Play, Square } from "lucide-react";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowLabel,
} from "@rome-os/ui/layout-form";
import { Spinner } from "@rome-os/ui/spinner";
import {
  VOICE_CONVERSATION_SPEEDS,
  VOICE_CONVERSATION_VOICES,
  type VoiceConversationMode,
  voiceConversationModeSchema,
  type VoiceConversationSettings,
  type VoiceConversationVoice,
  voiceConversationSettingsSchema,
} from "@rome/api-types/voice-conversation";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TextSkeleton } from "@/components/inline-skeleton";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { useVoiceConversationInfo } from "@/hooks/use-voice-conversation-info";
import { fetchJson } from "@/lib/fetch-json";
import { patchQueries } from "@/lib/query-client";
import { createPcmPlayer, type PcmPlayer } from "@/lib/voice-conversation/player";
import { awaitsFirstRead } from "@/lib/first-read";

const SETTINGS_URL = "/api/voice-conversation/settings";
const WAV_HEADER_BYTES = 44;
const settingsKey = ["voice-conversation", "settings"];

const modeKey = ["voice-conversation", "mode"];
const modeUrl = "/api/voice-conversation/mode";

export function VoiceModeRows({ ready }: { ready: boolean }) {
  const id = useId();
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const info = useVoiceConversationInfo();
  const available = ready && Boolean(info.data?.available);
  const fallback = t("system.voiceConversation.loadFailed");
  const query = useQuery({
    queryKey: modeKey,
    refetchOnMount: "always",
    queryFn: async ({ signal }) =>
      voiceConversationModeSchema.parse(await fetchJson<unknown>(modeUrl, { signal, fallback })),
  });
  const save = useMutation({
    mutationFn: async (next: VoiceConversationMode) =>
      voiceConversationModeSchema.parse(
        await fetchJson<unknown>(modeUrl, {
          method: "PUT",
          json: next,
          fallback: t("system.voiceConversation.modeError"),
        }),
      ),
    onMutate: () => client.cancelQueries({ queryKey: modeKey }),
    onSuccess: (value) => patchQueries<VoiceConversationMode>(client, modeKey, () => value),
  });
  const selected = save.isPending ? save.variables.mode : query.data?.mode;
  const error = save.error ?? query.error;
  return (
    <>
      <FormRow>
        <FormRowHeading>
          <FormRowLabel htmlFor={id}>{t("system.voiceConversation.mode")}</FormRowLabel>
          <FormRowDescription aria-live="polite" role={error ? "alert" : undefined}>
            {error?.message ??
              (available
                ? t("system.voiceConversation.modeHint")
                : t("system.voiceConversation.modeUnavailable"))}
          </FormRowDescription>
        </FormRowHeading>
        <FormRowControl>
          <Select
            value={selected ?? ""}
            disabled={!available || !query.data || save.isPending}
            onValueChange={(mode) => save.mutate(voiceConversationModeSchema.parse({ mode }))}
          >
            <SelectTrigger id={id} aria-label={t("system.voiceConversation.mode")}>
              <SelectValue placeholder={t("system.voiceConversation.classic")} />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value="classic">{t("system.voiceConversation.classic")}</SelectItem>
              <SelectItem value="omnio">Omnio</SelectItem>
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>
      {ready && selected !== "omnio" && <VoiceConversationRows />}
    </>
  );
}

/**
 * How Rome speaks in a voice conversation: its voice, which plays a sample as
 * it is picked, and how fast. Every conversation reads them as it starts, on
 * the web and on iPhone. Absent where no voice conversation is offered.
 */
export function VoiceConversationRows({
  ready = true,
}: {
  /** False while it is not known whether voice is offered here: nothing can be changed yet. */
  ready?: boolean;
}) {
  const { t, i18n } = useTranslation("settings");
  const uid = useId();
  const client = useQueryClient();
  const info = useVoiceConversationInfo();
  const fallback = t("system.voiceConversation.loadFailed");
  const query = useQuery({
    queryKey: settingsKey,
    enabled: Boolean(info.data?.available),
    queryFn: async ({ signal }) =>
      voiceConversationSettingsSchema.parse(
        await fetchJson<unknown>(SETTINGS_URL, { signal, fallback }),
      ),
  });
  const mutation = useMutation({
    mutationFn: async (next: VoiceConversationSettings) =>
      voiceConversationSettingsSchema.parse(
        await fetchJson<unknown>(SETTINGS_URL, { method: "PUT", json: next, fallback }),
      ),
    // A read still on its way began before the save, so it would bring the old choice back.
    onMutate: () => client.cancelQueries({ queryKey: settingsKey }),
    // So does one that began while the save was on its way: it is cancelled
    // before the saved choice goes in, then read again.
    onSuccess: (settings) =>
      patchQueries<VoiceConversationSettings>(client, settingsKey, () => settings),
  });
  const sample = useSample(i18n.language.startsWith("zh") ? "zh" : "en");
  const rows = useRememberedCount(
    "voice-conversation-rows",
    info.data && (info.data.available ? 2 : 0),
    0,
  );
  // While the check runs, the rows stand in for themselves: without settings
  // every control is disabled, and the words wrap as they will.
  if (awaitsFirstRead(info) ? rows === 0 : !info.data?.available) return null;

  const settings = mutation.isPending ? mutation.variables : query.data;
  const update = (patch: Partial<VoiceConversationSettings>, hear: boolean) => {
    if (!settings) return;
    const next = { ...settings, ...patch };
    mutation.mutate(next);
    if (hear) sample.play(next);
  };
  const failed = query.isError || mutation.isError;
  const reading = awaitsFirstRead(query);
  const sampleLabel = sample.playing
    ? t("system.voiceConversation.stopSample")
    : t("system.voiceConversation.playSample");
  const status = failed
    ? fallback
    : sample.failed
      ? t("system.voiceConversation.sampleFailed")
      : t("system.voiceConversation.voice.description");

  return (
    <>
      <FormRow>
        <FormRowHeading>
          <FormRowLabel htmlFor={`${uid}-voice`}>
            {t("system.voiceConversation.voice.title")}
          </FormRowLabel>
          <FormRowDescription aria-live="polite" role={failed ? "alert" : undefined}>
            {status}
          </FormRowDescription>
        </FormRowHeading>
        <FormRowControl>
          {/* Filled glyphs, and a pressed look while a sample loads or plays, as the microphone shows. */}
          <Button
            variant={sample.playing ? "secondary" : "ghost"}
            size="icon-sm"
            disabled={!ready || !settings}
            aria-pressed={sample.playing}
            aria-label={sampleLabel}
            title={sampleLabel}
            onClick={() => (sample.playing ? sample.stop() : settings && sample.play(settings))}
          >
            {sample.loading ? (
              <Spinner size="sm" label={t("system.voiceConversation.loadingSample")} />
            ) : sample.playing ? (
              <Square aria-hidden className="fill-current" />
            ) : (
              <Play aria-hidden className="translate-x-px fill-current" />
            )}
          </Button>
          <Select
            value={settings?.voice ?? ""}
            // One save at a time, so an older answer never replaces a newer pick.
            disabled={!ready || !settings || mutation.isPending}
            onValueChange={(voice) => update({ voice: voice as VoiceConversationVoice }, true)}
          >
            <SelectTrigger
              id={`${uid}-voice`}
              aria-label={t("system.voiceConversation.voice.title")}
            >
              {/* The name only: the list says what each voice sounds like. */}
              <SelectValue
                placeholder={
                  reading ? (
                    <TextSkeleton>{VOICE_CONVERSATION_VOICES[0].id}</TextSkeleton>
                  ) : undefined
                }
              >
                {settings?.voice}
              </SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {VOICE_CONVERSATION_VOICES.map((voice) => (
                <SelectItem key={voice.id} value={voice.id}>
                  <span className="flex flex-col">
                    <span>{voice.id}</span>
                    <span className="text-aux text-muted-foreground">
                      {t(`system.voiceConversation.voices.${voice.id}`)}
                    </span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>
      <FormRow>
        <FormRowHeading>
          <FormRowLabel htmlFor={`${uid}-speed`}>
            {t("system.voiceConversation.speed.title")}
          </FormRowLabel>
          <FormRowDescription>{t("system.voiceConversation.speed.description")}</FormRowDescription>
        </FormRowHeading>
        <FormRowControl>
          <Select
            value={settings ? String(settings.speed) : ""}
            disabled={!ready || !settings || mutation.isPending}
            onValueChange={(speed) => update({ speed: Number(speed) }, true)}
          >
            <SelectTrigger
              id={`${uid}-speed`}
              aria-label={t("system.voiceConversation.speed.title")}
            >
              <SelectValue placeholder={reading ? <TextSkeleton>1.1×</TextSkeleton> : undefined} />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {VOICE_CONVERSATION_SPEEDS.map((speed) => (
                <SelectItem key={speed} value={String(speed)}>
                  {`${speed}×`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FormRowControl>
      </FormRow>
    </>
  );
}

/**
 * Plays a sample of a voice at a speed, on the player a voice conversation
 * plays its reply on: opened from the click, so a browser that plays only
 * from a gesture, as iOS Safari does, still plays the sample once it is in.
 * The sample plays as it streams in, and one heard before plays again at once.
 * A new sample stops the one playing.
 */
function useSample(language: "zh" | "en") {
  const [playing, setPlaying] = useState(false);
  // Asked for and not in yet: nothing sounds.
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = useRef<{
    player: PcmPlayer;
    abort: AbortController;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  // The samples heard in full while Settings is open, by voice, speed and language.
  const heard = useRef(new Map<string, { pcm: ArrayBuffer; sampleRate: number }>());

  // Ends the sample, loading or playing, and changes no state, so it also runs as Settings goes away.
  const release = () => {
    const was = current.current;
    current.current = null;
    if (!was) return;
    was.abort.abort();
    if (was.timer) clearTimeout(was.timer);
    was.player.close();
  };

  const stop = () => {
    release();
    setPlaying(false);
    setLoading(false);
  };

  const play = (settings: VoiceConversationSettings) => {
    release();
    const mine = { player: createPcmPlayer(), abort: new AbortController() } as NonNullable<
      typeof current.current
    >;
    current.current = mine;
    setPlaying(true);
    setLoading(true);
    setFailed(false);
    // Stops once all that was queued has played.
    const stopWhenPlayed = () => {
      mine.timer = setTimeout(() => {
        if (current.current === mine) stop();
      }, mine.player.ahead() * 1000);
    };
    const key = `${settings.voice} ${settings.speed} ${language}`;
    const known = heard.current.get(key);
    if (known) {
      mine.player.play(known.pcm, known.sampleRate);
      setLoading(false);
      stopWhenPlayed();
      return;
    }
    void (async () => {
      const response = await fetch("/api/voice-conversation/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...settings, language }),
        signal: mine.abort.signal,
      });
      if (!response.ok || !response.body) throw new Error(String(response.status));
      const reader = response.body.getReader();
      // A WAV file of mono 16-bit PCM: its sample rate, then its samples after the 44-byte header.
      let sampleRate = 0;
      let rest = new Uint8Array(0);
      const pcm: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (current.current !== mine) return;
        if (done) break;
        rest = joined(rest, value);
        if (!sampleRate) {
          if (rest.byteLength < WAV_HEADER_BYTES) continue;
          sampleRate = new DataView(rest.buffer, rest.byteOffset).getUint32(24, true);
          rest = rest.subarray(WAV_HEADER_BYTES);
        }
        // Whole samples only; an odd byte waits for the next part.
        const whole = rest.byteLength - (rest.byteLength % 2);
        if (whole === 0) continue;
        const part = rest.slice(0, whole);
        rest = rest.subarray(whole);
        if (pcm.length === 0) setLoading(false);
        pcm.push(part);
        mine.player.play(part.buffer, sampleRate);
      }
      if (sampleRate) heard.current.set(key, { pcm: joined(...pcm).buffer, sampleRate });
      stopWhenPlayed();
    })().catch(() => {
      if (current.current !== mine) return;
      release();
      setPlaying(false);
      setLoading(false);
      setFailed(true);
    });
  };

  // Leaving Settings ends the sample, also one still loading.
  useEffect(() => release, []);

  return { play, stop, playing, loading, failed };
}

/** The bytes of `parts`, one after another, in a buffer of their own. */
function joined(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
