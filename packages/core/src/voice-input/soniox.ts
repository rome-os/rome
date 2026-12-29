// Soniox real-time adapter. Protocol: https://docs.soniox.com/stt/api-reference/websocket-api

import WebSocket from "ws";
import type {
  Transcriber,
  TranscriptionListener,
  TranscriptionMode,
  TranscriptionStream,
} from "./transcriber.js";

export const SONIOX_DEFAULT_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
export const SONIOX_DEFAULT_MODEL = "stt-rt-v6";

interface SonioxToken {
  text: string;
  is_final: boolean;
  /** Where the token ends, in milliseconds of the stream's audio. */
  end_ms?: number;
}

interface SonioxResponse {
  tokens?: SonioxToken[];
  finished?: boolean;
  error_code?: number;
  error_type?: string;
  error_message?: string;
}

// A temporary key's stream reached the time Rome Cloud gave it.
const EXPIRED = "temp_api_key_session_expired";

// How long the provider has to accept the connection.
export const SONIOX_CONNECT_TIMEOUT_MS = 10_000;

// Control tokens such as `<end>` and `<fin>` mark endpoints, not speech.
const CONTROL_TOKEN = /^<[a-z]+>$/;
// Where endpoint detection says a turn ends.
const END_TOKEN = "<end>";

// Waits for a speaker who pauses in the middle of a sentence. A faster setting
// ends their turn there, and Rome answers half of it. An endpoint comes at most
// 2.5 s after speech ends. https://docs.soniox.com/stt/rt/endpoint-detection
const CONVERSATION_ENDPOINTS = {
  enable_endpoint_detection: true,
  endpoint_latency_adjustment_level: 0,
  endpoint_sensitivity: -0.3,
  max_endpoint_delay_ms: 2500,
};

// Soniox ends a stream that hears nothing for 20 s. In conversation mode a
// keepalive goes out after this long without audio.
export const SONIOX_KEEPALIVE_MS = 10_000;

export function createSonioxTranscriber(options: {
  apiKey: string;
  url?: string;
  model?: string;
  connectTimeoutMs?: number;
  keepaliveMs?: number;
}): Transcriber {
  const url = options.url ?? SONIOX_DEFAULT_URL;
  const model = options.model ?? SONIOX_DEFAULT_MODEL;
  const connectTimeoutMs = options.connectTimeoutMs ?? SONIOX_CONNECT_TIMEOUT_MS;
  const keepaliveMs = options.keepaliveMs ?? SONIOX_KEEPALIVE_MS;
  return {
    place: { provider: "Soniox", host: new URL(url).host },
    model,
    providerId: "soniox",
    open: ({ sampleRate, terms, mode }, listener) =>
      openSonioxStream(url, options.apiKey, model, sampleRate, listener, connectTimeoutMs, terms, {
        mode: mode ?? "dictation",
        keepaliveMs,
      }),
  };
}

function openSonioxStream(
  url: string,
  apiKey: string,
  model: string,
  sampleRate: number,
  listener: TranscriptionListener,
  connectTimeoutMs: number,
  terms: readonly string[] | undefined,
  { mode, keepaliveMs }: { mode: TranscriptionMode; keepaliveMs: number },
): TranscriptionStream {
  const conversation = mode === "conversation";
  // A long-lived key and a temporary one both go in the header. Soniox
  // refuses the old `api_key` field of the start request from January 2027.
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  // Audio and the end frame wait here until the start request is out.
  const queued: (Uint8Array | string)[] = [];
  let done = false;
  let finishing = false;
  let sentBytes = 0;
  // Whether the client is showing unsettled text that a later response may clear.
  let shown = false;
  let keepalive: ReturnType<typeof setTimeout> | null = null;

  const connecting = setTimeout(
    () => stop(() => listener.onFailure("unavailable", "connect timed out")),
    connectTimeoutMs,
  );

  const stop = (outcome: () => void) => {
    if (done) return;
    done = true;
    clearTimeout(connecting);
    if (keepalive) clearTimeout(keepalive);
    outcome();
    ws.removeAllListeners();
    ws.on("error", () => {});
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate();
  };

  // Restarted by every frame, so a keepalive goes out only while no audio flows.
  const armKeepalive = () => {
    if (!conversation || done || finishing) return;
    if (keepalive) clearTimeout(keepalive);
    keepalive = setTimeout(() => {
      keepalive = null;
      if (done || finishing || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "keepalive" }));
      armKeepalive();
    }, keepaliveMs);
  };
  const deliver = (frame: Uint8Array | string) => {
    ws.send(frame);
    if (typeof frame !== "string") sentBytes += frame.byteLength;
    armKeepalive();
  };
  const send = (frame: Uint8Array | string) => {
    if (ws.readyState === WebSocket.OPEN) deliver(frame);
    else queued.push(frame);
  };

  ws.on("open", () => {
    clearTimeout(connecting);
    ws.send(
      JSON.stringify({
        model,
        audio_format: "pcm_s16le",
        sample_rate: sampleRate,
        num_channels: 1,
        language_hints: ["en", "zh"],
        ...(terms?.length ? { context: { terms } } : {}),
        ...(conversation ? CONVERSATION_ENDPOINTS : {}),
      }),
    );
    for (const frame of queued.splice(0)) deliver(frame);
    armKeepalive();
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary || done) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }
    const response = readResponse(parsed);
    if (!response) {
      stop(() => listener.onFailure("unavailable", "malformed response"));
      return;
    }
    if (response.error_code !== undefined) {
      const detail = `${response.error_code} ${response.error_message ?? ""}`.trim();
      const expired =
        response.error_type === EXPIRED || (response.error_message ?? "").includes(EXPIRED);
      const refused =
        response.error_code === 400 || response.error_code === 401 || response.error_code === 403;
      stop(() =>
        listener.onFailure(expired ? "expired" : refused ? "refused" : "unavailable", detail),
      );
      return;
    }
    let settled = "";
    let pending = "";
    let spokeUntilMs: number | undefined;
    let endpoint = false;
    for (const token of response.tokens ?? []) {
      if (token.text === END_TOKEN) endpoint = true;
      if (CONTROL_TOKEN.test(token.text)) continue;
      if (token.is_final) settled += token.text;
      else pending += token.text;
      if (typeof token.end_ms === "number" && token.text.trim())
        spokeUntilMs = Math.max(spokeUntilMs ?? 0, token.end_ms);
    }
    // Each response replaces the unsettled tail, so one with no tokens clears
    // whatever was still pending.
    if (response.tokens && (settled || pending || shown)) {
      listener.onText(settled, pending, spokeUntilMs);
      shown = pending !== "";
    }
    // After the turn's text, so the listener already holds every word of it.
    if (endpoint && conversation && !done) listener.onEndpoint?.();
    if (response.finished) stop(() => listener.onEnd());
  });

  ws.on("unexpected-response", (_req, res) => {
    const status = res.statusCode ?? 0;
    stop(() =>
      listener.onFailure(
        status === 401 || status === 403 ? "refused" : "unavailable",
        `HTTP ${status}`,
      ),
    );
  });
  ws.on("error", (error) => stop(() => listener.onFailure("unavailable", error.message)));
  ws.on("close", (code) =>
    stop(() =>
      listener.onFailure(
        "unavailable",
        finishing ? `closed ${code} before finishing` : `closed ${code}`,
      ),
    ),
  );

  return {
    sendAudio(chunk) {
      if (done || finishing || chunk.byteLength === 0) return;
      send(chunk);
    },
    finish() {
      if (done || finishing) return;
      finishing = true;
      if (keepalive) clearTimeout(keepalive);
      // An empty text frame ends the stream; an empty binary frame does not.
      send("");
    },
    abort() {
      stop(() => {});
    },
    get sentBytes() {
      return sentBytes;
    },
  };
}

// A provider message is read before any field of it is used: a malformed one
// stops the stream rather than throwing out of the socket's handler.
function readResponse(value: unknown): SonioxResponse | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const response = value as Record<string, unknown>;
  if (response.error_code !== undefined && typeof response.error_code !== "number") return null;
  if (response.error_type !== undefined && typeof response.error_type !== "string") return null;
  if (response.error_message !== undefined && typeof response.error_message !== "string")
    return null;
  if (response.tokens !== undefined) {
    if (!Array.isArray(response.tokens)) return null;
    for (const token of response.tokens) {
      if (typeof token !== "object" || token === null || typeof token.text !== "string")
        return null;
    }
  }
  return response as SonioxResponse;
}
