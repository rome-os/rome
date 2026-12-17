export function unionGithubEvents(existing: string[] | undefined, requested: string[]): string[] {
  if (existing?.includes("*") || requested.includes("*")) return ["*"];
  const out: string[] = [];
  for (const event of [...(existing ?? []), ...requested]) {
    if (!out.includes(event)) out.push(event);
  }
  return out;
}

function errorStatus(err: unknown): unknown {
  return typeof err === "object" && err !== null ? (err as { status?: unknown }).status : null;
}

export function isNonRetryableUpdateFailure(err: unknown): boolean {
  return isHookGone(err) || errorStatus(err) === 422;
}

/** GitHub no longer has the hook the call named. */
export function isHookGone(err: unknown): boolean {
  const status = errorStatus(err);
  return status === 404 || status === 410;
}
