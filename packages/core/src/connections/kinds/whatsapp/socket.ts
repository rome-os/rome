// Opens the linked-device socket to WhatsApp Web, the connection's one
// platform boundary: tests hand the adapter another opener.

import type { AuthenticationState, WASocket } from "@whiskeysockets/baileys";
import { Effect, Exit, type Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { requireOnFirstUse } from "../../../lib/require-on-first-use.js";
import { createLogger } from "../../../logger.js";
import { describeCause, WhatsAppUnavailable } from "./errors.js";

// Baileys loads when WhatsApp is first used, not with every boot.
const baileys =
  requireOnFirstUse<typeof import("@whiskeysockets/baileys")>("@whiskeysockets/baileys");

const log = createLogger("whatsapp");

/** Opens a socket over `auth`, which closing the scope ends. */
export type OpenWhatsAppSocket = (
  auth: AuthenticationState,
) => Effect.Effect<WASocket, WhatsAppUnavailable, Scope.Scope>;

const WA_SW_URL = "https://web.whatsapp.com/sw.js";
const WA_SW_HEADERS = {
  "sec-fetch-site": "none",
  "user-agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

/** The version WhatsApp Web runs now, or null when it can't be read. */
export const readWaWebVersion = Effect.gen(function* () {
  const text = yield* HttpClient.get(WA_SW_URL, { headers: WA_SW_HEADERS }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.timeout("5 seconds"),
    // The request poses as a browser, which sends no trace headers.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
  const revision = text.match(/\\?"client_revision\\?":\s*(\d+)/)?.[1];
  if (!revision) return yield* Effect.fail(new Error("client_revision not found"));
  const version: [number, number, number] = [2, 3000, Number(revision)];
  log.info("using latest wa web version", { version });
  return version;
}).pipe(
  Effect.catch((error) => {
    log.warn("failed to fetch latest wa web version, using library default", {
      error: error.message,
    });
    return Effect.succeed(null);
  }),
);

/** {@link readWaWebVersion}, kept for an hour once read. */
const keptWaWebVersion = Effect.runSync(
  Effect.cachedWithTTL(readWaWebVersion.pipe(Effect.provide(FetchHttpClient.layer)), (exit) =>
    Exit.isSuccess(exit) && exit.value ? "1 hour" : 0,
  ),
);

export const openWhatsAppSocket: OpenWhatsAppSocket = Effect.fn("WhatsApp.openSocket")(
  function* (auth) {
    const version = yield* keptWaWebVersion;
    return yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          baileys().default({
            auth,
            printQRInTerminal: false,
            // Request the on-link history sync. This must be true: with it false,
            // Baileys logs "History sync is disabled by config, not waiting for
            // notification" and discards the INITIAL_BOOTSTRAP blob WhatsApp sends —
            // so `messaging-history.set` never fires and the address book never
            // populates. WhatsApp only hands a linked device a bounded recent window
            // anyway (not the full archive), which matches the "recent history" goal.
            syncFullHistory: true,
            ...(version ? { version } : {}),
          }),
        catch: (cause) => new WhatsAppUnavailable({ message: describeCause(cause), cause }),
      }),
      (sock) => Effect.sync(() => sock.end(undefined)),
    );
  },
);
