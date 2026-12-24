// An action may take the account it uses among its arguments. Its input schema says so
// on that field, in one of two ways:
// - `"x-account-of": "<field that names the service>"`: an account of that service,
//   beside it. For an action that calls whichever service its arguments name.
// - `"x-channel-of": "<field that names the platform>"`: the channel of an account on
//   that platform, given in place of it.

/** The only account there is, by each way an argument can name it. */
export interface OnlyAccount {
  ofService?: { service: string; account: string };
  onPlatform?: { platform: string; channel: string };
}

type InputSchema = Record<string, unknown> | undefined;

/** The field `keyword` is on, and the field it points to. */
function declared(inputSchema: InputSchema, keyword: "x-account-of" | "x-channel-of") {
  const fields = (inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [field, schema] of Object.entries(fields)) {
    const of = schema?.[keyword];
    if (typeof of === "string") return { field, of };
  }
  return undefined;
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
  const service = args[account.of];
  if (typeof service !== "string") return null;
  const accounts = accountsOf(service.toLowerCase());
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
    const service = args[account.of];
    // A service is named in any case.
    if (typeof service === "string" && service.toLowerCase() === ofService.service) {
      return { ...args, [account.field]: ofService.account };
    }
  }
  const channel = declared(inputSchema, "x-channel-of");
  if (onPlatform && channel && !args[channel.field]) {
    const { [channel.of]: platform, ...rest } = args;
    if (platform === onPlatform.platform) return { ...rest, [channel.field]: onPlatform.channel };
  }
  return undefined;
}
