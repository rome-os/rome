// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { Microphone } from "@/lib/voice-input/microphone";
import {
  type ConversationDeps,
  type ConversationStopReason,
  startVoiceConversation,
} from "./conversation";
import type { PcmPlayer } from "./player";

/** Stands in for Rome's voice conversation socket. */
function fakeSocket() {
  const socket = {
    readyState: 0 as number,
    sent: [] as Array<string | ArrayBuffer>,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    send(data: string | ArrayBuffer) {
      socket.sent.push(data);
    },
    close() {
      socket.readyState = 3;
    },
    open() {
      socket.readyState = 1;
      socket.onopen?.();
    },
    say(message: object) {
      socket.onmessage?.({ data: JSON.stringify(message) });
    },
    text: () =>
      socket.sent.filter((f): f is string => typeof f === "string").map((f) => JSON.parse(f)),
  };
  return socket;
}

function setup(refuse?: string, chat: string | (() => Promise<string>) = "concierge") {
  const socket = fakeSocket();
  // The first socket, then one for each time the page calls again.
  const sockets = [socket];
  let opened = 0;
  let onAudio: (chunk: ArrayBuffer) => void = () => {};
  const played: Array<[number, number]> = [];
  let cleared = 0;
  let closedPlayer = false;
  let ahead = 0;
  const player: PcmPlayer = {
    play: (chunk, rate) => played.push([chunk.byteLength, rate]),
    clear: () => {
      cleared += 1;
    },
    ahead: () => ahead,
    close: () => {
      closedPlayer = true;
    },
  };
  let micClosed = false;
  const deps: ConversationDeps = {
    openMicrophone: async (audio) => {
      if (refuse) throw new DOMException("no", refuse);
      onAudio = audio;
      return {
        sampleRate: 16000,
        finish: async () => {},
        close: () => {
          micClosed = true;
        },
        level: () => 0.8,
      } satisfies Microphone;
    },
    openSocket: () => {
      if (opened === sockets.length) sockets.push(fakeSocket());
      return sockets[opened++] as never;
    },
    createPlayer: () => player,
  };
  const states: string[] = [];
  const ended: Array<ConversationStopReason | null> = [];
  const unsent: string[] = [];
  const heard: string[] = [];
  const captions: string[] = [];
  const reconnecting: boolean[] = [];
  const turns: Array<[string, string]> = [];
  const conversation = startVoiceConversation(
    chat,
    {
      onState: (s) => states.push(s),
      onEnded: (r, words) => {
        ended.push(r);
        unsent.push(words);
      },
      onHeard: (text) => heard.push(text),
      onCaption: (text, own) => captions.push(own ? `(${text})` : text),
      // A blank stands for the reply's end, and a dash for a pause in it.
      onPlayed: (over) => captions.push(over ? "" : "-"),
      onReconnecting: (on) => reconnecting.push(on),
      onTurn: (text, inputId) => turns.push([text, inputId]),
    },
    deps,
  );
  return {
    socket,
    conversation,
    states,
    ended,
    unsent,
    heard,
    captions,
    reconnecting,
    sockets,
    turns,
    setAhead: (seconds: number) => {
      ahead = seconds;
    },
    played,
    cleared: () => cleared,
    closedPlayer: () => closedPlayer,
    micClosed: () => micClosed,
    speak: (bytes: number) => onAudio(new ArrayBuffer(bytes)),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => rs.restoreAllMocks());

describe("a voice conversation in the browser", () => {
  it("starts in its chat, sends the microphone, and plays Rome's reply at the rate Rome names", async () => {
    const c = setup();
    await settle();
    c.socket.open();
    expect(c.socket.text()).toEqual([{ type: "start", chatId: "concierge", sampleRate: 16000 }]);
    c.speak(320);
    expect(c.socket.sent.at(-1)).toBeInstanceOf(ArrayBuffer);

    c.socket.say({ type: "ready", sampleRate: 24000 });
    c.socket.say({ type: "state", state: "speaking" });
    c.socket.onmessage?.({ data: new ArrayBuffer(480) });
    expect(c.states).toEqual(["speaking"]);
    expect(c.played).toEqual([[480, 24000]]);

    c.socket.say({ type: "clear" });
    expect(c.cleared()).toBe(1);
  });

  it("shows what Rome hears until the turn is sent, and each caption as its audio starts", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      const audio = () => c.socket.onmessage?.({ data: new ArrayBuffer(480) });
      c.socket.say({ type: "heard", settled: "Book a ", pending: "table" });
      c.socket.say({ type: "turn", text: "Book a table", inputId: "spoken-1" });
      expect(c.heard).toEqual(["Book a table", ""]);
      expect(c.turns).toEqual([["Book a table", "spoken-1"]]);
      expect(c.captions).toEqual([""]);

      // A caption waits for its sentence's audio, still being made.
      c.socket.say({ type: "caption", text: "Sure." });
      rs.advanceTimersByTime(500);
      expect(c.captions).toEqual([""]);
      audio();
      rs.advanceTimersByTime(0);
      expect(c.captions).toEqual(["", "Sure."]);

      // The second sentence's audio plays after the first's.
      c.setAhead(1.5);
      c.socket.say({ type: "caption", text: "For how many?" });
      audio();
      rs.advanceTimersByTime(1_400);
      expect(c.captions).toEqual(["", "Sure."]);
      rs.advanceTimersByTime(100);
      expect(c.captions).toEqual(["", "Sure.", "For how many?"]);

      // Rome thinks between sentences: the next caption still shows with its audio.
      c.setAhead(0);
      c.socket.say({ type: "caption", text: "Indoors?" });
      c.socket.say({ type: "state", state: "thinking" });
      audio();
      c.socket.say({ type: "state", state: "speaking" });
      rs.advanceTimersByTime(1_000);
      expect(c.captions).toEqual(["", "Sure.", "For how many?", "Indoors?"]);

      // Speaking over the reply drops the captions not shown yet.
      c.setAhead(1);
      c.socket.say({ type: "caption", text: "Or outside?" });
      audio();
      c.socket.say({ type: "clear" });
      rs.advanceTimersByTime(2_000);
      expect(c.captions).toEqual(["", "Sure.", "For how many?", "Indoors?", ""]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps the last caption until its audio has played here, though Rome already says listening", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      c.socket.say({ type: "caption", text: "Done." });
      c.socket.onmessage?.({ data: new ArrayBuffer(480) });
      rs.advanceTimersByTime(0);
      // Delivered late, all at once: the audio still has 2 s to play when Rome says listening.
      c.setAhead(2);
      c.socket.say({ type: "state", state: "listening" });
      rs.advanceTimersByTime(1_900);
      expect(c.captions).toEqual(["Done."]);
      rs.advanceTimersByTime(100);
      expect(c.captions).toEqual(["Done.", ""]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("drops a caption still waiting when the turn is sent", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      c.setAhead(0.5);
      c.socket.say({ type: "caption", text: "Bye." });
      c.socket.onmessage?.({ data: new ArrayBuffer(480) });
      c.socket.say({ type: "caption", text: "See you." });
      c.socket.say({ type: "turn", text: "Wait", inputId: "spoken-2" });
      c.socket.onmessage?.({ data: new ArrayBuffer(480) });
      rs.advanceTimersByTime(1_000);
      expect(c.captions).toEqual([""]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("creates a draft's chat once the microphone is on, then starts in it", async () => {
    const order: string[] = [];
    const c = setup(undefined, async () => {
      order.push("chat");
      return "topic-1";
    });
    await settle();
    c.socket.open();
    expect(order).toEqual(["chat"]);
    expect(c.socket.text()).toEqual([{ type: "start", chatId: "topic-1", sampleRate: 16000 }]);

    const refusedMic = setup("NotAllowedError", async () => {
      order.push("refused");
      return "topic-2";
    });
    await settle();
    expect(refusedMic.ended).toEqual(["microphone-blocked"]);
    expect(order).toEqual(["chat"]);
  });

  it("ends as refused when a draft's chat cannot be created", async () => {
    const c = setup(undefined, async () => {
      throw new Error("no");
    });
    await settle();
    expect(c.ended).toEqual(["chat-refused"]);
    expect(c.micClosed()).toBe(true);
  });

  it("sends no audio while muted", async () => {
    const c = setup();
    await settle();
    c.socket.open();
    c.conversation.setMuted(true);
    const before = c.socket.sent.length;
    c.speak(320);
    expect(c.socket.sent.length).toBe(before);
    c.conversation.setMuted(false);
    c.speak(320);
    expect(c.socket.sent.length).toBe(before + 1);
  });

  it("ends when the guardian ends it, telling Rome and letting go of the microphone and the speaker", async () => {
    const c = setup();
    await settle();
    c.socket.open();
    c.conversation.end();
    expect(c.socket.text().at(-1)).toEqual({ type: "stop" });
    expect(c.ended).toEqual([null]);
    expect(c.micClosed()).toBe(true);
    expect(c.closedPlayer()).toBe(true);
  });

  it("hands back the words Rome heard and never sent, but not what may be Rome's own voice", async () => {
    const c = setup();
    await settle();
    c.socket.open();
    c.socket.say({ type: "heard", settled: "Book a table", pending: "" });
    c.socket.say({ type: "turn", text: "Book a table" });
    c.socket.say({ type: "heard", settled: "for four ", pending: "at seven" });
    c.conversation.end();
    expect(c.unsent).toEqual(["for four at seven"]);

    // Heard just after Rome spoke, it may still be its own voice.
    const after = setup();
    await settle();
    after.socket.open();
    after.socket.say({ type: "state", state: "speaking" });
    after.socket.say({ type: "state", state: "listening" });
    after.socket.say({ type: "heard", settled: "the place you liked", pending: "" });
    after.conversation.end();
    expect(after.unsent).toEqual([""]);

    // Spoken over, Rome stops: what it hears is the guardian's.
    const over = setup();
    await settle();
    over.socket.open();
    over.socket.say({ type: "state", state: "speaking" });
    over.socket.say({ type: "heard", settled: "No wait, ", pending: "make it eight" });
    over.socket.say({ type: "clear" });
    over.socket.say({ type: "state", state: "listening" });
    over.conversation.end();
    expect(over.unsent).toEqual(["No wait, make it eight"]);

    // While Rome speaks, what is heard may be its own voice.
    const speaking = setup();
    await settle();
    speaking.socket.open();
    speaking.socket.say({ type: "state", state: "speaking" });
    speaking.socket.say({ type: "heard", settled: "Sure, for", pending: "" });
    speaking.conversation.end();
    expect(speaking.unsent).toEqual([""]);

    // Begun while Rome thinks, the turn is the guardian's, even once Rome speaks.
    const thinking = setup();
    await settle();
    thinking.socket.open();
    thinking.socket.say({ type: "state", state: "thinking" });
    thinking.socket.say({ type: "heard", settled: "", pending: "Actually" });
    thinking.socket.say({ type: "state", state: "speaking" });
    thinking.conversation.end();
    expect(thinking.unsent).toEqual(["Actually"]);

    // A conversation that stops on its own hands them back too.
    const lost = setup();
    await settle();
    lost.socket.open();
    lost.socket.say({ type: "heard", settled: "", pending: "Remind me" });
    lost.socket.onclose?.();
    expect(lost.ended).toEqual(["connection-lost"]);
    expect(lost.unsent).toEqual(["Remind me"]);
  });

  it("gives the socket 10 s to open, then 3 s of quiet from Rome", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      rs.advanceTimersByTime(9_000);
      expect(c.ended).toEqual([]);
      c.socket.open();
      rs.advanceTimersByTime(2_500);
      c.socket.say({ type: "alive" });
      rs.advanceTimersByTime(2_500);
      expect(c.ended).toEqual([]);
      rs.advanceTimersByTime(600);
      expect(c.ended).toEqual(["connection-lost"]);

      const slow = setup();
      await rs.advanceTimersByTimeAsync(0);
      rs.advanceTimersByTime(10_000);
      expect(slow.ended).toEqual(["connection-lost"]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("ends with Rome's reason, or the microphone's", async () => {
    const c = setup();
    await settle();
    c.socket.open();
    c.socket.say({ type: "error", reason: "chat-refused" });
    expect(c.ended).toEqual(["chat-refused"]);

    // Rome hung up a call no one spoke on.
    const idle = setup();
    await settle();
    idle.socket.open();
    idle.socket.say({ type: "ended", reason: "idle" });
    expect(idle.ended).toEqual(["idle"]);

    // A reason this client does not know ends it as for none.
    const later = setup();
    await settle();
    later.socket.open();
    later.socket.say({ type: "ended", reason: "something-new" });
    expect(later.ended).toEqual([null]);

    const blocked = setup("NotAllowedError");
    await settle();
    expect(blocked.ended).toEqual(["microphone-blocked"]);
  });

  it("tells a pause in the reply, once its audio has played, from its end", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      const audio = () => c.socket.onmessage?.({ data: new ArrayBuffer(480) });
      c.socket.say({ type: "caption", text: "One moment." });
      audio();
      c.socket.say({ type: "state", state: "speaking" });
      rs.advanceTimersByTime(0);
      c.setAhead(0.3);
      c.socket.say({ type: "state", state: "thinking" });
      rs.advanceTimersByTime(300);
      expect(c.captions).toEqual(["One moment.", "-"]);

      c.setAhead(0);
      c.socket.say({ type: "caption", text: "Okay, bye.", own: true });
      audio();
      c.socket.say({ type: "state", state: "listening" });
      rs.advanceTimersByTime(0);
      expect(c.captions).toEqual(["One moment.", "-", "(Okay, bye.)", ""]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("calls again when a call Rome answered loses its connection, as the same call", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      rs.advanceTimersByTime(2_000);
      c.socket.say({ type: "heard", settled: "Remind", pending: "" });
      // Nothing from Rome for 3 s.
      rs.advanceTimersByTime(3_000);
      expect(c.reconnecting).toEqual([true]);
      expect(c.heard.at(-1)).toBe("");
      expect(c.cleared()).toBe(1);

      // The first try fails; the next comes a second later.
      rs.advanceTimersByTime(1);
      expect(c.sockets).toHaveLength(2);
      c.sockets[1]?.onclose?.();
      rs.advanceTimersByTime(1_000);
      const next = c.sockets[2];
      next?.open();
      expect(next?.text()).toEqual([
        { type: "start", chatId: "concierge", sampleRate: 16000, elapsedMs: 6_001 },
      ]);
      // Audio is dropped until Rome is ready.
      c.speak(320);
      expect(next?.sent).toHaveLength(1);
      next?.say({ type: "ready", sampleRate: 24000 });
      expect(c.reconnecting).toEqual([true, false]);
      c.speak(320);
      expect(next?.sent).toHaveLength(2);
      expect(c.ended).toEqual([]);

      // The guardian hangs up as on any call.
      c.conversation.end();
      expect(next?.text().at(-1)).toEqual({ type: "stop" });
      expect(c.ended).toEqual([null]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps calling while Rome cannot reach its speech service either, but not when the chat refuses", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      window.dispatchEvent(new Event("offline"));
      rs.advanceTimersByTime(1);
      c.sockets.at(-1)?.open();
      c.sockets.at(-1)?.say({ type: "error", reason: "speaking-failed" });
      expect(c.ended).toEqual([]);
      rs.advanceTimersByTime(1_000);
      expect(c.sockets).toHaveLength(3);
      c.sockets.at(-1)?.open();
      c.sockets.at(-1)?.say({ type: "ready", sampleRate: 24000 });
      expect(c.reconnecting).toEqual([true, false]);

      c.sockets.at(-1)?.onclose?.();
      rs.advanceTimersByTime(1);
      c.sockets.at(-1)?.open();
      c.sockets.at(-1)?.say({ type: "error", reason: "chat-refused" });
      expect(c.ended).toEqual(["chat-refused"]);
    } finally {
      rs.useRealTimers();
    }
  });

  it("gives up 30 s after the connection was lost", async () => {
    rs.useFakeTimers();
    try {
      const c = setup();
      await rs.advanceTimersByTimeAsync(0);
      c.socket.open();
      c.socket.say({ type: "ready", sampleRate: 24000 });
      c.socket.onclose?.();
      for (let i = 0; i < 29; i++) {
        rs.advanceTimersByTime(1_000);
        c.sockets.at(-1)?.onclose?.();
      }
      expect(c.ended).toEqual([]);
      for (let i = 0; i < 3; i++) {
        rs.advanceTimersByTime(1_000);
        c.sockets.at(-1)?.onclose?.();
      }
      expect(c.ended).toEqual(["connection-lost"]);
      expect(c.micClosed()).toBe(true);
    } finally {
      rs.useRealTimers();
    }
  });

  /** A call Rome answered, on fake timers. */
  async function answered() {
    const c = setup();
    await rs.advanceTimersByTimeAsync(0);
    c.socket.open();
    c.socket.say({ type: "ready", sampleRate: 24000 });
    return c;
  }

  it("gives up after 30 s though a new connection is open and Rome says it is there", async () => {
    rs.useFakeTimers();
    try {
      const c = await answered();
      c.socket.onclose?.();
      rs.advanceTimersByTime(1);
      const next = c.sockets.at(-1);
      next?.open();
      for (let i = 0; i < 29; i++) {
        rs.advanceTimersByTime(1_000);
        next?.say({ type: "alive" });
      }
      expect(c.ended).toEqual([]);
      rs.advanceTimersByTime(1_000);
      expect(c.ended).toEqual(["connection-lost"]);
      expect(c.sockets).toHaveLength(2);
      expect(c.micClosed()).toBe(true);
    } finally {
      rs.useRealTimers();
    }
  });

  it("tells Rome of a hang-up while it calls again, on a connection of its own", async () => {
    rs.useFakeTimers();
    try {
      const c = await answered();
      c.socket.onclose?.();
      rs.advanceTimersByTime(1);
      c.conversation.end();
      expect(c.ended).toEqual([null]);
      expect(c.sockets).toHaveLength(3);
      c.sockets[2]?.open();
      expect(c.sockets[2]?.text().map((m) => m.type)).toEqual(["start", "stop"]);

      // A call Rome never answered has no meeting to end.
      const unanswered = setup();
      await rs.advanceTimersByTimeAsync(0);
      unanswered.conversation.end();
      expect(unanswered.sockets).toHaveLength(1);
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps the words heard before the connection was lost until a later turn goes", async () => {
    rs.useFakeTimers();
    try {
      const hungUp = await answered();
      hungUp.socket.say({ type: "heard", settled: "Remind", pending: " me" });
      hungUp.socket.onclose?.();
      hungUp.conversation.end();
      expect(hungUp.unsent).toEqual(["Remind me"]);

      const lost = await answered();
      lost.socket.say({ type: "heard", settled: "Remind", pending: "" });
      lost.socket.onclose?.();
      rs.advanceTimersByTime(30_000);
      expect(lost.ended).toEqual(["connection-lost"]);
      expect(lost.unsent).toEqual(["Remind"]);

      const back = await answered();
      back.socket.say({ type: "heard", settled: "Remind", pending: "" });
      back.socket.onclose?.();
      rs.advanceTimersByTime(1);
      const next = back.sockets.at(-1);
      next?.open();
      next?.say({ type: "ready", sampleRate: 24000 });
      next?.say({ type: "turn", text: "Remind me at nine", inputId: "in-1" });
      back.conversation.end();
      expect(back.unsent).toEqual([""]);
    } finally {
      rs.useRealTimers();
    }
  });
});
