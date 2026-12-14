// Whether opening the sign-in page should go straight to Rome Cloud, with no
// click. It does unless the person just signed out here, or an attempt started
// this way a moment ago and came back to this page without signing anyone in.
//
// localStorage rather than sessionStorage, for the reason login-return gives:
// a home-screen web app is not guaranteed to keep sessionStorage across the
// trip to Rome Cloud, and losing the mark there would start the trip again.
const SIGNED_OUT_KEY = "rome-signed-out";
const STARTED_AT_KEY = "rome-login-autostart-at";
// Longer than a round trip that fails at once, shorter than a person coming
// back to a Rome they left.
const RESTART_AFTER_MS = 2 * 60_000;

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Unpersistable: the sign-in page then waits for the click.
  }
}

/** The person signed out here, so the page waits for them to sign in again. */
export function markSignedOut(): void {
  write(SIGNED_OUT_KEY, "1");
}

/** The person started a sign-in by hand, which ends the wait after a sign-out. */
export function clearSignedOut(): void {
  write(SIGNED_OUT_KEY, null);
}

/**
 * Claims the one automatic start this visit may make. Answers false after a
 * sign-out, soon after an earlier automatic start, and when the claim cannot
 * be stored, since an unstored claim could not stop the next one.
 */
export function claimAutoStart(now = Date.now()): boolean {
  if (read(SIGNED_OUT_KEY) !== null) return false;
  const startedAt = Number(read(STARTED_AT_KEY));
  if (Number.isFinite(startedAt) && startedAt > 0 && now - startedAt < RESTART_AFTER_MS) {
    return false;
  }
  write(STARTED_AT_KEY, String(now));
  return read(STARTED_AT_KEY) === String(now);
}

/**
 * Records an automatic start that Rome Cloud's link asked for, so that coming
 * back to the sign-in page right after it waits for the click too.
 */
export function markAutoStarted(now = Date.now()): void {
  write(STARTED_AT_KEY, String(now));
}
