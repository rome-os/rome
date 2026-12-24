// An action that calls whichever service its arguments name, such as a proxy, takes
// the account as an argument too. Its input schema says so on that field:
// `"x-account-of": "<field that names the service>"`.

const ACCOUNT_OF = "x-account-of";

interface AccountArgument {
  /** The field that names the account. */
  account: string;
  /** The field that names the service, by its id in any case. */
  service: string;
}

/** The account argument `inputSchema` declares, if it declares one. */
export function accountArgumentOf(
  inputSchema: Record<string, unknown> | undefined,
): AccountArgument | undefined {
  const fields = (inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [account, field] of Object.entries(fields)) {
    const service = field?.[ACCOUNT_OF];
    if (typeof service === "string") return { account, service };
  }
  return undefined;
}

/** `args` with `account` written in, when they call `service` and name no account.
 *  Undefined for any other call. */
export function withAccountArgument(
  inputSchema: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
  service: string,
  account: string,
): Record<string, unknown> | undefined {
  const argument = accountArgumentOf(inputSchema);
  if (!argument || args[argument.account] !== undefined) return undefined;
  const named = args[argument.service];
  if (typeof named !== "string" || named.toLowerCase() !== service) return undefined;
  return { ...args, [argument.account]: account };
}
