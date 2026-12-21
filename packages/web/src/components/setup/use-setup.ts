/**
 * the setup polling runner. A single hook every service's connect
 * card uses: start (or re-attach to) a grant's setup, submit input, cancel,
 * and poll while the coroutine awaits an external event (a `presenting` state).
 * The hook is transport-only; rendering is the standard renderers' job.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelSetup,
  isTerminalSetup,
  readSetupState,
  startSetup,
  startSetupAt,
  submitSetupInput,
  trackCancellableSetupStart,
  type SetupState,
} from "@/lib/setup-api";

export interface UseSetupOptions {
  /** Connection id, or the bare service name for a never-connected service. */
  idOrKind: string;
  grant: string;
  /** Where core says to start this setup (a kind's `connect.start`, an
   *  account's `reconnect.start`). Given, it is used in place of
   *  `idOrKind` and `grant`. */
  startAt?: string;
  /** The chat that asked for the account, told once it connects. */
  chatId?: string;
  /** Cancel the setup when the card unmounts. */
  cancelOnLeave?: boolean;
  /** A live setup id discovered on the connection response — the hook
   *  re-attaches to it (polls its state) instead of starting fresh. */
  activeCid?: string | null;
  /** Fired once when the setup reaches `done`, with the connection it
   *  connected when core reports it — the card refreshes connections so the
   *  slot flips to connected. */
  onDone?: (connectionId: string | null) => void;
}

// Poll interval while the setup awaits an external event.
const POLL_MS = 2000;

function cancelAbandonedSetup(cid: string) {
  void cancelSetup(cid).catch(() => {});
}

export interface SetupRunner {
  cid: string | null;
  state: SetupState | null;
  busy: boolean;
  error: string | null;
  start: (force?: boolean) => void;
  submit: (answers: Record<string, string>) => void;
  cancel: () => void;
  /** Drop all local setup state (cid, state, busy, error). The card calls this
   *  after a disconnect so a stale terminal `done`/`cancelled` view doesn't block
   *  a fresh Connect in the same detail view. */
  reset: () => void;
}

export function useSetup(options: UseSetupOptions): SetupRunner {
  const { idOrKind, grant, startAt, chatId, activeCid, onDone } = options;
  const cancelOnLeave = options.cancelOnLeave ?? false;
  const [cid, setCid] = useState<string | null>(activeCid ?? null);
  const [state, setState] = useState<SetupState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const doneFiredRef = useRef(false);
  // Set once the card unmounts, so a start that answers afterwards is not
  // left running.
  const unmountedRef = useRef(false);
  const liveCidRef = useRef<string | null>(activeCid ?? null);
  // The cid reset() dropped: the adopt effect must not immediately re-adopt it
  // from a stale `activeCid` discovery (the refresh that clears the discovery
  // races the reset). A fresh start() supersedes the dismissal.
  const dismissedCidRef = useRef<string | null>(null);
  // Bumped by reset() and start(), so an answer to a request sent before
  // either is dropped instead of landing on the next attempt.
  const generationRef = useRef(0);
  // The generation the current cid belongs to.
  const cidGenerationRef = useRef(0);

  const settle = useCallback(
    (next: SetupState) => {
      if (isTerminalSetup(next)) liveCidRef.current = null;
      setState(next);
      if (next.status === "done" && !doneFiredRef.current) {
        doneFiredRef.current = true;
        onDone?.(next.grant?.connectionId ?? null);
      }
    },
    [onDone],
  );

  const reset = useCallback(() => {
    generationRef.current += 1;
    liveCidRef.current = null;
    setCid((current) => {
      dismissedCidRef.current = current;
      return null;
    });
    setState(null);
    setBusy(false);
    setError(null);
    doneFiredRef.current = false;
  }, []);

  // Adopt a discovered live setup (re-attach on reopen). Reset the local state
  // when switching to a different setup so the poll effect actually re-attaches
  // (a retained terminal state would otherwise suppress polling). A cid the
  // card explicitly reset() is not re-adopted.
  useEffect(() => {
    if (activeCid && activeCid !== cid && activeCid !== dismissedCidRef.current) {
      cidGenerationRef.current = generationRef.current;
      liveCidRef.current = activeCid;
      setCid(activeCid);
      setState(null);
      doneFiredRef.current = false;
    }
  }, [activeCid, cid]);

  const start = useCallback(
    (force = false) => {
      setBusy(true);
      setError(null);
      generationRef.current += 1;
      const generation = generationRef.current;
      const starting = (async () => {
        const result = startAt
          ? await startSetupAt(startAt, { force, chatId })
          : await startSetup(idOrKind, grant, { force });
        if (unmountedRef.current) {
          // The card that asked went away first, so nothing could finish this
          // new account's setup.
          if (cancelOnLeave && result.ok && result.start.cid)
            cancelAbandonedSetup(result.start.cid);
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
        dismissedCidRef.current = null;
        cidGenerationRef.current = generation;
        liveCidRef.current = result.start.cid ?? null;
        setCid(result.start.cid ?? null);
        settle(result.start.state);
      })();
      if (cancelOnLeave) trackCancellableSetupStart(starting);
    },
    [idOrKind, grant, startAt, chatId, cancelOnLeave, settle],
  );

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

  // Poll while the coroutine awaits an external event — the states that change
  // without guardian input on this page. `awaiting-redirect` is one of them
  // whenever the hand-off went to the system browser (the desktop shell): the
  // return leg resumes the coroutine in that other browser, so this window
  // learns the setup connected only by asking.
  useEffect(() => {
    if (!cid) return;
    if (state && state.status !== "presenting" && state.status !== "awaiting-redirect") return;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      const next = await readSetupState(cid);
      // A restart or reset since this cid was adopted makes its answer stale.
      if (cancelled || cidGenerationRef.current !== generationRef.current || next === undefined)
        return;
      if (next === null) {
        // The setup is gone (e.g. a server restart lost the in-memory session):
        // drop the stale state so the card can offer a fresh start.
        reset();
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
  // answers. That includes a setup this card re-attached to. A reload or a
  // closed tab runs no cleanup, so its setup runs until the next Add re-attaches
  // to it.
  useEffect(() => {
    if (!cancelOnLeave) return;
    return () => {
      if (liveCidRef.current) cancelAbandonedSetup(liveCidRef.current);
    };
  }, [cancelOnLeave]);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  return { cid, state, busy, error, start, submit, cancel, reset };
}
