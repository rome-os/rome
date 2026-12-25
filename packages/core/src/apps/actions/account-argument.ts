// An action may take the account it uses among its arguments. Its input schema says so
// on that field, in one of two ways:
// - `"x-account-of": "<field that names the service>"`: an account of that service,
//   beside it. For an action that calls whichever service its arguments name. One that
//   always calls the same service gives `{ service: "<its id>" }` instead of the field.
// - `"x-channel-of": "<field that names the platform>"`: the channel of an account on
//   that platform, given in place of it.

/** The only account there is, by each way an argument can name it. */
export interface OnlyAccount {
  ofService?: { service: string; account: string };
  onPlatform?: { platform: string; channel: string };
}

type InputSchema = Record<string, unknown> | undefined;

/** The field `keyword` is on, and what it says. */
function declared(inputSchema: InputSchema, keyword: "x-account-of" | "x-channel-of") {
  const fields = (inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [field, schema] of Object.entries(fields)) {
    const of = schema?.[keyword];
    if (of !== undefined) return { field, of };
  }
  return undefined;
}

/** The id of the service a call with `args` means, when `of` tells one. */
function serviceIn(of: unknown, args: Record<string, unknown>): string | undefined {
  const service = typeof of === "string" ? args[of] : (of as { service?: unknown } | null)?.service;
  // A service is named in any case.
  return typeof service === "string" ? service.toLowerCase() : undefined;
}

/** The field that names the account of the service the arguments name, if there is one. */
export function accountFieldOf(inputSchema: InputSchema): string | undefined {
  return declared(inputSchema, "x-account-of")?.field;
}

/** Why a saved call must name an account among its arguments and does not: the service
 *  they name has several. Null for any other call. */
export function accountArgumentMissing(
  inputSchema: InputSchema,
  args: Record<string, unknown>,
  accountsOf: (service: string) => readonly string[],
): string | null {
  const account = declared(inputSchema, "x-account-of");
  if (!account || args[account.field] !== undefined) return null;
  const service = serviceIn(account.of, args);
  if (service === undefined) return null;
  const accounts = accountsOf(service);
  if (accounts.length < 2) return null;
  return `${service} has more than one account, so say which one in args, as ${account.field}: ${accounts.join(", ")}.`;
}

/** `args` with the `only` account written in, when they mean it without naming it.
 *  Undefined for any other call. */
export function withAccountArgument(
  inputSchema: InputSchema,
  args: Record<string, unknown>,
  { ofService, onPlatform }: OnlyAccount,
): Record<string, unknown> | undefined {
  const account = declared(inputSchema, "x-account-of");
  if (ofService && account && args[account.field] === undefined) {
    if (serviceIn(account.of, args) === ofService.service) {
      return { ...args, [account.field]: ofService.account };
    }
  }
  const channel = declared(inputSchema, "x-channel-of");
  if (onPlatform && typeof channel?.of === "string" && !args[channel.field]) {
    const { [channel.of]: platform, ...rest } = args;
    if (platform === onPlatform.platform) return { ...rest, [channel.field]: onPlatform.channel };
  }
  return undefined;
}
