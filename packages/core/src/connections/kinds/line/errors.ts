// The ways a call to LINE fails, each its own type, so a caller's type says
// which it must handle.

import { Data } from "effect";

const TOKEN_PATH = "/oauth2/v3/token";

/** LINE refused the account's id and secret, or a token minted from them:
 *  the guardian pastes them again to fix it. */
export class LineCredentialRefused extends Data.TaggedError("LineCredentialRefused")<{
  readonly status: number;
  readonly path: string;
  readonly message: string;
}> {}

/** LINE answered this request with an error status. `body` is what it said. */
export class LineRefused extends Data.TaggedError("LineRefused")<{
  readonly status: number;
  readonly path: string;
  readonly body: string;
  readonly message: string;
}> {}

/** Nothing answered the request in time. */
export class LineUnreachable extends Data.TaggedError("LineUnreachable")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export type LineError = LineCredentialRefused | LineRefused | LineUnreachable;

/** LINE's error answer to `path`, as the failure it is. */
export function refusal(status: number, path: string, body: string): LineError {
  const message = `LINE refused ${path} (${status}): ${body.slice(0, 300)}`;
  return status === 401 || (path === TOKEN_PATH && status === 400)
    ? new LineCredentialRefused({ status, path, message })
    : new LineRefused({ status, path, body, message });
}
