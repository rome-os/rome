import { useEffect, useRef, useState } from "react";
import { INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS } from "@/lib/connections-api";
import type { ApiConnection, Kind } from "@/lib/connections-api";
import { isElectronShell } from "@/lib/electron-shell";
import { openPlatformPage } from "@/lib/external-page";

export interface InstallStep {
  /** The guardian pressed Connect on this page. */
  watch: () => void;
  /** A connect this page showed finished. */
  connected: () => void;
}

/**
 * Goes on to GitHub's install page once Rome's GitHub App connects and reaches
 * no installation, so connecting and picking repositories is one trip. In a
 * browser the OAuth callback tab does that. In the desktop shell the callback
 * runs in the system browser, which has no dashboard session to count with, so
 * the page does it once the connect it watches finishes.
 *
 * "Just connected" lasts until the installations are known, so a later change
 * never sends the guardian away, and no longer than the dashboard's quick reads
 * of an unknown count: a late answer must not pull the guardian off a page they
 * are by then using.
 */
export function useInstallStep(kind: Kind, connections: readonly ApiConnection[]): InstallStep {
  const own = connections.filter((entry) => entry.connectionKind === kind.kind);
  const install = own.find((entry) => entry.install)?.install;
  const url = install?.url ?? null;
  const installations = install?.installations ?? null;
  const account = kind.accounts[0];
  const state = account ? (account.status.state === "broken" ? "broken" : "connected") : null;

  const [justConnected, setJustConnected] = useState(false);
  // The list can show the new account before the setup's last poll, which
  // removes Connect, so the page notices the change too. Only a connect this
  // page started or showed counts, not one from another browser that a refresh
  // happens to bring.
  const unconnected = useRef(state === null);
  const watched = useRef(false);
  if (own.some((entry) => Object.keys(entry.setups).length > 0)) watched.current = true;
  useEffect(() => {
    if (unconnected.current && watched.current && state === "connected" && isElectronShell()) {
      setJustConnected(true);
    }
    unconnected.current = state === null;
    watched.current = false;
  }, [state]);
  useEffect(() => {
    if (!justConnected) return;
    const expire = setTimeout(() => setJustConnected(false), INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS);
    return () => clearTimeout(expire);
  }, [justConnected]);
  useEffect(() => {
    if (!justConnected || state !== "connected" || installations === null) return;
    setJustConnected(false);
    if (installations === 0 && url) openPlatformPage(url);
  }, [justConnected, state, installations, url]);

  return {
    watch: () => {
      watched.current = true;
    },
    connected: () => {
      if (isElectronShell()) setJustConnected(true);
    },
  };
}
