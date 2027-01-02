import { describe, expect, it } from "@rstest/core";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import type { VoiceInputSource } from "../../voice-input/index.js";
import type { SettingsRepository } from "../../db/repositories/settings.js";
import { SpeakerError } from "../../voice-output/speaker.js";
import type { SpeakerSource, SpeakingChoice } from "../../voice-output/speaker-source.js";
import { voiceConversationRoutes } from "./voice-conversation.js";

const guardian: SessionActor = { kind: "guardian", userId: "seat", via: "cookie" };
const speaker = { open: async () => ({ ok: false, reason: "not-configured" }) } as SpeakerSource;
/** Settings kept in memory. */
const memorySettings = () => {
  const stored = new Map<string, unknown>();
  return {
    stored,
    repo: {
      get: async (key: string) => stored.get(key) ?? null,
      update: (key: string, fn: (stored: unknown) => unknown) =>
        stored.set(key, fn(stored.get(key))),
      set: async (key: string, value: unknown) => void stored.set(key, value),
    } as unknown as SettingsRepository,
  };
};
// Rome Cloud's voice input list, as the microphone reads it.
const voiceList = (available: boolean) => {
  const asked = { count: 0 };
  const source = {
    available: () => true,
    info: async () => {
      asked.count++;
      return { available, place: null };
    },
  } as unknown as VoiceInputSource;
  return { source, asked };
};

async function ask(
  actor: SessionActor,
  deps: Omit<Parameters<typeof voiceConversationRoutes>[0], "settingsRepo">,
) {
  const app = voiceConversationRoutes({
    settingsRepo: memorySettings().repo,
    ...deps,
  });
  const request = async () => (await app.request("/voice-conversation")).json();
  return runWithSessionActor(actor, request);
}

describe("GET /api/voice-conversation", () => {
  it("offers a voice conversation to the guardian whose account is on the voice input list", async () => {
    expect(await ask(guardian, { speaker, voiceInput: voiceList(true).source })).toEqual({
      available: true,
    });
  });

  it("offers none to an account off the list, as the microphone shows none", async () => {
    expect(await ask(guardian, { speaker, voiceInput: voiceList(false).source })).toEqual({
      available: false,
    });
    expect(await ask(guardian, { speaker })).toEqual({ available: false });
  });

  it("offers none without a speaker", async () => {
    expect(await ask(guardian, { voiceInput: voiceList(true).source })).toEqual({
      available: false,
    });
  });
});

describe("voice conversation settings", () => {
  const routes = (deps: { speaker?: SpeakerSource; available?: boolean } = {}) => {
    const settings = memorySettings();
    const app = voiceConversationRoutes({
      settingsRepo: settings.repo,
      speaker: deps.speaker ?? speaker,
      voiceInput: voiceList(deps.available ?? true).source,
    });
    const call = (actor: SessionActor, path: string, init?: RequestInit) =>
      runWithSessionActor(actor, () => app.request(path, init));
    return { settings, call };
  };
  const put = (body: unknown): RequestInit => ({
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("keeps separate modes for each person, without a client-selected owner", async () => {
    const { call } = routes();
    const first: SessionActor = { kind: "visitor", accountId: "one", email: "one@example.org" };
    const second: SessionActor = { kind: "visitor", accountId: "two", email: "two@example.org" };
    const path = "/voice-conversation/mode";
    const read = async (actor: SessionActor) => (await call(actor, path)).json();
    expect(await read(guardian)).toEqual({ mode: "classic" });
    expect((await call(first, path, put({ mode: "omnio", owner: "guardian" }))).status).toBe(400);
    expect((await call({ kind: "anonymous" }, path, put({ mode: "omnio" }))).status).toBe(403);
    const local = { ...guardian, via: "loopback" as const };
    expect((await call(local, path, put({ mode: "omnio" }))).status).toBe(403);
    await Promise.all([
      call(first, path, put({ mode: "omnio" })),
      call(guardian, path, put({ mode: "omnio" })),
    ]);
    expect(await read(first)).toEqual({ mode: "omnio" });
    expect(await read(guardian)).toEqual({ mode: "omnio" });
    expect(await read(second)).toEqual({ mode: "classic" });
    await call(guardian, path, put({ mode: "classic" }));
    expect(await read(guardian)).toEqual({ mode: "classic" });
    expect(await read(first)).toEqual({ mode: "omnio" });
  });
  it("does not grant access by selecting Omnio", async () => {
    const { call } = routes({ available: false });
    expect((await call(guardian, "/voice-conversation/mode", put({ mode: "omnio" }))).status).toBe(
      403,
    );
    expect(
      (await call(guardian, "/voice-conversation/mode", put({ mode: "classic" }))).status,
    ).toBe(200);
  });

  it("answers the defaults, then keeps a picked voice and speed", async () => {
    const { call, settings } = routes();
    expect(await (await call(guardian, "/voice-conversation/settings")).json()).toEqual({
      voice: "Iris",
      speed: 1,
    });
    const saved = await call(
      guardian,
      "/voice-conversation/settings",
      put({ voice: "Reid", speed: 1.2 }),
    );
    expect(saved.status).toBe(200);
    expect(await (await call(guardian, "/voice-conversation/settings")).json()).toEqual({
      voice: "Reid",
      speed: 1.2,
    });
    expect(settings.stored.get("voiceMode.speaking")).toEqual({ voice: "Reid", speed: 1.2 });
  });

  it("refuses a voice it does not list and a speed the provider cannot take", async () => {
    const { call, settings } = routes();
    expect(
      (await call(guardian, "/voice-conversation/settings", put({ voice: "Nobody", speed: 1 })))
        .status,
    ).toBe(400);
    expect(
      (await call(guardian, "/voice-conversation/settings", put({ voice: "Reid", speed: 2 })))
        .status,
    ).toBe(400);
    expect(settings.stored.size).toBe(0);
  });

  it("plays a sample of a voice at a speed, as a WAV file", async () => {
    const choices: (SpeakingChoice | undefined)[] = [];
    const said: string[] = [];
    const speaking = {
      async open(listener, choice) {
        choices.push(choice);
        return {
          ok: true,
          provider: "soniox",
          session: {
            format: { encoding: "pcm_s16le", sampleRate: 24_000 },
            say(id: string, text: string) {
              said.push(text);
              listener.onAudio({ sentenceId: id, streamId: "s", pcm: new Uint8Array(480) });
              listener.onSentenceEnd(id);
            },
            stop: () => [],
            close: () => {},
          },
        };
      },
    } as SpeakerSource;
    const { call } = routes({ speaker: speaking });
    const response = await call(guardian, "/voice-conversation/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "Grace", speed: 0.9, language: "zh" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
    expect(bytes.byteLength).toBe(44 + 480);
    // It sounds as a conversation would: the language picks only the sentence.
    expect(choices).toEqual([{ voice: "Grace", speed: 0.9 }]);
    expect(said).toEqual(["你好，我是 Rome。今天想聊点什么？"]);
  });

  /** A speaker whose one sentence speaks only as the test says. */
  const heldSpeaker = () => {
    let listener: Parameters<SpeakerSource["open"]>[0] | undefined;
    const held = { closed: 0, said: false };
    const source = {
      async open(next) {
        listener = next;
        return {
          ok: true,
          provider: "soniox",
          session: {
            format: { encoding: "pcm_s16le", sampleRate: 24_000 },
            say() {
              held.said = true;
            },
            stop: () => [],
            close() {
              held.closed++;
            },
          },
        };
      },
    } as SpeakerSource;
    const speak = (bytes: number) =>
      listener?.onAudio({ sentenceId: "sample", streamId: "s", pcm: new Uint8Array(bytes) });
    return {
      source,
      held,
      speak,
      end: () => listener?.onSentenceEnd("sample"),
      fail: () =>
        listener?.onSentenceError("sample", new SpeakerError("provider-unavailable", "gone")),
    };
  };
  const preview = (call: ReturnType<typeof routes>["call"]) =>
    call(guardian, "/voice-conversation/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice: "Iris", speed: 1, language: "en" }),
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("answers with the first audio, while the rest is still spoken", async () => {
    const voice = heldSpeaker();
    const answered = preview(routes({ speaker: voice.source }).call);
    await settle();
    expect(voice.held.said).toBe(true);
    voice.speak(480);
    // In before the sentence ends: the whole sample is not waited for.
    const response = await answered;
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let got = 0;
    while (got < 44 + 480) got += (await reader.read()).value?.byteLength ?? 0;
    expect(got).toBe(44 + 480);
    voice.speak(240);
    voice.end();
    let rest = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += value.byteLength;
    }
    expect(rest).toBe(240);
    expect(voice.held.closed).toBe(1);
  });

  it("breaks off the sample when the voice stops partway", async () => {
    const voice = heldSpeaker();
    const answered = preview(routes({ speaker: voice.source }).call);
    await settle();
    voice.speak(480);
    const response = await answered;
    voice.fail();
    await expect(response.arrayBuffer()).rejects.toThrow();
    expect(voice.held.closed).toBe(1);
  });

  it("stops speaking when Settings no longer listens", async () => {
    const voice = heldSpeaker();
    const answered = preview(routes({ speaker: voice.source }).call);
    await settle();
    voice.speak(480);
    await (await answered).body?.cancel();
    expect(voice.held.closed).toBe(1);
  });

  it("says the voice could not be had when it fails before any audio", async () => {
    const voice = heldSpeaker();
    const answered = preview(routes({ speaker: voice.source }).call);
    await settle();
    voice.fail();
    expect((await answered).status).toBe(502);
    expect(voice.held.closed).toBe(1);
  });

  it("plays nothing where no conversation is offered, and says so when the voice cannot be had", async () => {
    const preview = {
      method: "POST",
      body: JSON.stringify({ voice: "Iris", speed: 1, language: "en" }),
    };
    expect(
      (await routes({ available: false }).call(guardian, "/voice-conversation/preview", preview))
        .status,
    ).toBe(404);
    expect((await routes().call(guardian, "/voice-conversation/preview", preview)).status).toBe(
      502,
    );
  });
});
