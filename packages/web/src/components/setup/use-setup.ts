/**
 * the setup polling runner. A single hook every service's connect
 * card uses: start (or re-attach to) a grant's setup, submit input, cancel,
 * and poll while the coroutine awaits an external event (a `presenting` state).
 * The hook is transport-only; rendering is the standard renderers' job.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelSetup,
  readSetupState,
  isTerminalSetup,
  startSetupAt,
  submitSetupInput,
  type SetupState,
} from "@/lib/setup-api";

export interface UseSetupOptions {
  /** Where core says to start this setup (a kind's `connect.start`, an
   *  account's `reconnect.start`). */
  startAt: string;
  /** The chat that asked for the account, told once it connects. */
  chatId?: string;
  /** Cancel the setup when the card unmounts. */
  cancelOnLeave?: boolean;
  /** Fired once when the setup reaches `done`, with the connection it
   *  connected when core reports it — the card refreshes connections so the
   *  slot flips to connected. */
  onDone?: (connectionId: string | null) => void;
}

// Poll interval while the setup awaits an external event.
const POLL_MS = 2000;

export interface SetupRunner {
  cid: string | null;
  state: SetupState | null;
  busy: boolean;
  error: string | null;
  start: (force?: boolean) => void;
  /** Follow a setup already running at `startAt`, by its id, from what the
   *  server says it is now. It is not this card's own, so leaving does not
   *  cancel it. */
  join: (cid: string) => void;
  submit: (answers: Record<string, string>) => void;
  cancel: () => void;
  /** Drop all local setup state (cid, state, busy, error). The card calls this
   *  after a disconnect so a stale terminal `done`/`cancelled` view doesn't block
   *  a fresh Connect in the same detail view. */
  reset: () => void;
}

export function useSetup(options: UseSetupOptions): SetupRunner {
  const { startAt, chatId, onDone } = options;
  const cancelOnLeave = options.cancelOnLeave ?? false;
  const [cid, setCid] = useState<string | null>(null);
  const [state, setState] = useState<SetupState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const doneFiredRef = useRef(false);
  // The latest onDone, so a caller's new function each render keeps the
  // runner's callbacks the same.
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  // Set once the card unmounts, so a start that answers afterwards is not
  // left running.
  const unmountedRef = useRef(false);
  // Bumped by reset() and start(), so an answer to a request sent before
  // either is dropped instead of landing on the next attempt.
  const generationRef = useRef(0);
  // The generation the current cid belongs to.
  const cidGenerationRef = useRef(0);
  // Whether this card started the current setup, rather than joined it
  // (by Continue, or a start the server answered with a running one).
  const ownRef = useRef(false);

  const settle = useCallback((next: SetupState) => {
    setState(next);
    if (next.status === "done" && !doneFiredRef.current) {
      doneFiredRef.current = true;
      onDoneRef.current?.(next.grant?.connectionId ?? null);
    }
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    setCid(null);
    setState(null);
    setBusy(false);
    setError(null);
    doneFiredRef.current = false;
  }, []);

  const start = useCallback(
    (force = false) => {
      setBusy(true);
      setError(null);
      generationRef.current += 1;
      const generation = generationRef.current;
      void (async () => {
        const result = await startSetupAt(startAt, { force, chatId });
        if (unmountedRef.current) {
          // The card that asked went away first, so nothing could finish this
          // new account's setup. One it rejoined is another page's.
          if (cancelOnLeave && result.ok && result.start.cid && !result.start.reattached) {
            void cancelSetup(result.start.cid);
          }
          return;
        }
        if (generation !== generationRef.current) return;
        setBusy(false);
        if (!result.ok) {
          // The setup still on screen stays live and keeps being polled.
          cidGenerationRef.current = generation;
          setError(result.error);
          return;
        }
        doneFiredRef.current = false;
        cidGenerationRef.current = generation;
        // A start the server joined to a running setup is another page's.
        ownRef.current = !result.start.reattached;
        setCid(result.start.cid ?? null);
        settle(result.start.state);
      })();
    },
    [startAt, chatId, cancelOnLeave, settle],
  );

  const join = useCallback((joined: string) => {
    generationRef.current += 1;
    cidGenerationRef.current = generationRef.current;
    ownRef.current = false;
    doneFiredRef.current = false;
    setBusy(false);
    setError(null);
    setState(null);
    // No state yet: the poll below reads it at once.
    setCid(joined);
  }, []);

  const submit = useCallback(
    (answers: Record<string, string>) => {
      // Answers go with the form they answer, so one that has passed by the
      // time they arrive is refused, not given to the next.
      if (!cid || state?.status !== "awaiting-input") return;
      const { step } = state;
      setBusy(true);
      setError(null);
      const generation = generationRef.current;
      void (async () => {
        const result = await submitSetupInput(cid, answers, step);
        if (generation !== generationRef.current) return;
        setBusy(false);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        settle(result.outcome.state);
      })();
    },
    [cid, state, settle],
  );

  const cancel = useCallback(() => {
    if (!cid) return;
    setBusy(true);
    const generation = generationRef.current;
    void (async () => {
      const next = await cancelSetup(cid);
      if (generation !== generationRef.current) return;
      setBusy(false);
      if (next) settle(next);
    })();
  }, [cid, settle]);

  // Poll until the setup ends: it changes without this page too. A hand-off
  // (`awaiting-redirect`) does so whenever the hand-off went to the system browser (the desktop shell): the
  // return leg resumes the coroutine in that other browser, so this window
  // learns the setup connected only by asking.
  // A form is polled too: another tab may answer or cancel it. The same form
  // read again is left alone, so what the guardian typed stays.
  useEffect(() => {
    if (!cid) return;
    if (state && isTerminalSetup(state)) return;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      const next = await readSetupState(cid);
      // A restart or reset since this cid was taken up makes its answer stale,
      // and a read the server could not answer says nothing.
      if (cancelled || cidGenerationRef.current !== generationRef.current || next === undefined) {
        return;
      }
      if (!next) {
        // The setup is gone (e.g. a server restart lost the in-memory session):
        // drop the stale state so the card can offer a fresh start.
        reset();
        return;
      }
      if (
        state?.status === "awaiting-input" &&
        next.status === "awaiting-input" &&
        next.step === state.step
      ) {
        return;
      }
      settle(next);
    };
    const handle = setInterval(() => void tick(), POLL_MS);
    // Fetch once immediately when we (re-)attach to an unseen setup.
    if (!state) void tick();
    return () => {
      cancelled = true;
      clearInterval(handle);
    };
  }, [cid, state, settle, reset]);

  // Clear `busy` once a terminal state lands. A submit or cancel request that
  // rejects never clears it itself, so a later poll reaching `failed` or
  // `cancelled` is what re-enables the card's buttons.
  const settled = state ? isTerminalSetup(state) : false;
  useEffect(() => {
    if (settled) setBusy(false);
  }, [settled]);

  // A new account's setup has no connection a reopened card could find it
  // through, so it ends with the card that started it, as does any setup whose
  // caller asks for that. Otherwise a flow left
  // running (a QR code still on a phone) could connect an account after the
  // guardian navigated away. A start still in flight is cancelled when it
  // answers. A setup the card joined is someone else's, and stays. A reload or
  // a closed tab runs no cleanup, so its setup runs until it is joined or
  // replaced.
  const liveCidRef = useRef<string | null>(null);
  liveCidRef.current = cid && !settled && ownRef.current ? cid : null;
  useEffect(() => {
    if (!cancelOnLeave) return;
    return () => {
      if (liveCidRef.current) void cancelSetup(liveCidRef.current);
    };
  }, [cancelOnLeave]);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  return { cid, state, busy, error, start, join, submit, cancel, reset };
}
