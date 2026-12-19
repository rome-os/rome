// Protocol budgets, atomic JSON batch checks, and safe output-schema compilation.
// Contract: docs/design/connections.md (item 11).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { activeExchange, remoteMcpFetch } from "./network.js";

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const DRAFT_07 = /^https?:\/\/json-schema\.org\/draft-07\/schema$/;
const SINGLE_SCHEMA_KEYS = new Set(
  "items additionalProperties unevaluatedProperties if then else not".split(" "),
);
const ARRAY_SCHEMA_KEYS = new Set("anyOf oneOf allOf prefixItems".split(" "));
const SCALAR_KEYS = new Set(
  "type description title $comment readOnly writeOnly deprecated default examples enum const required minimum maximum exclusiveMinimum exclusiveMaximum multipleOf minLength maxLength minItems maxItems minProperties maxProperties format".split(
    " ",
  ),
);
const compiledSchemas = new WeakMap<object, JsonSchemaValidator<unknown>>();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Compiles a restricted Draft 7 or 2020-12 output schema. Rejects pattern unconditionally. */
export function compileOutputSchema(schema: object): JsonSchemaValidator<unknown> {
  const cached = compiledSchemas.get(schema);
  if (cached) return cached;
  function fail(): never {
    throw new Error("Unsupported MCP output schema");
  }
  if (Buffer.byteLength(JSON.stringify(schema)) > 32 * 1024) return fail();

  function inspect(node: unknown): void {
    if (typeof node === "boolean") return;
    if (!isPlainObject(node)) return fail();
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("x-")) Reflect.deleteProperty(node, key);
      else if (key === "properties") {
        if (!isPlainObject(value)) return fail();
        for (const child of Object.values(value)) inspect(child);
      } else if (key === "dependentRequired") {
        if (!isPlainObject(value)) return fail();
        for (const list of Object.values(value))
          if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) return fail();
      } else if (SINGLE_SCHEMA_KEYS.has(key)) inspect(value);
      else if (ARRAY_SCHEMA_KEYS.has(key)) {
        if (!Array.isArray(value)) return fail();
        for (const child of value) inspect(child);
      } else if (!SCALAR_KEYS.has(key)) return fail();
    }
  }

  const { $id: _id, $schema, ...body } = structuredClone(schema) as Record<string, unknown>;
  inspect(body);
  const dialect = String($schema ?? DRAFT_2020_12).replace(/#$/, "");
  const Engine = dialect === DRAFT_2020_12 ? Ajv2020 : DRAFT_07.test(dialect) ? Ajv : fail();
  const ajv = new Engine({
    strict: false,
    strictSchema: true,
    ownProperties: true,
    validateFormats: false,
  });
  const validator = new AjvJsonSchemaValidator(ajv).getValidator(body as JsonSchemaType);
  compiledSchemas.set(schema, validator);
  return validator;
}

/** Creates an MCP Client that defers output-schema compilation until a tool is validated. */
export function createRemoteMcpClient(): Client {
  const jsonSchemaValidator = {
    getValidator<T>(schema: JsonSchemaType) {
      return (input: unknown) =>
        compileOutputSchema(schema)(input) as ReturnType<JsonSchemaValidator<T>>;
    },
  };
  return new Client({ name: "Rome", version: "1.0" }, { jsonSchemaValidator });
}

const isResponseEnvelope = (value: unknown) =>
  isPlainObject(value) &&
  (isJSONRPCResultResponse(value) ||
    isJSONRPCErrorResponse(value) ||
    "result" in value ||
    "error" in value);

/** Builds a Streamable HTTP transport with session budgets and atomic JSON batch validation. */
export function createRemoteMcpTransport(
  url: URL,
  options: Pick<StreamableHTTPClientTransportOptions, "fetch"> = {},
): StreamableHTTPClientTransport {
  const innerFetch = options.fetch ?? remoteMcpFetch;
  let remainingRequests = 4;
  let remainingNodes = 32_000;
  let transport: StreamableHTTPClientTransport;

  function withinBudget(value: unknown, depth = 0): boolean {
    if (--remainingNodes < 0 || depth > 48) return false;
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value))
      return value.length <= 512 && value.every((item) => withinBudget(item, depth + 1));
    for (const key in value)
      if (Object.hasOwn(value, key) && !withinBudget(Reflect.get(value, key), depth + 1))
        return false;
    return true;
  }

  function validateMessage(message: unknown): void {
    const active = activeExchange.getStore();
    const isRequest = isPlainObject(message) && isJSONRPCRequest(message);
    const isResponse = isResponseEnvelope(message);
    const responseId = isPlainObject(message) ? message.id : undefined;
    if (
      (isRequest && --remainingRequests < 0) ||
      (isResponse && (active?.id === undefined || responseId !== active.id || active.answered)) ||
      !withinBudget(message)
    ) {
      void transport.close();
      throw new Error("Invalid or oversized MCP exchange");
    }
    if (isResponse && active) active.answered = true;
  }

  const guardedFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const response = await innerFetch(input, init);
    const media = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (media !== "application/json") return response;
    // Validate the entire JSON payload or batch before the SDK parses and dispatches its first entry.
    const parseJson = response.json.bind(response);
    response.json = async () => {
      const data = await parseJson();
      const items = Array.isArray(data) ? data : [data];
      if (items.length > 16) {
        void transport.close();
        throw new Error("MCP batch too large");
      }
      for (const item of items) validateMessage(item);
      const active = activeExchange.getStore();
      if (active) active.prevalidated += items.length;
      return data;
    };
    return response;
  };

  transport = new StreamableHTTPClientTransport(url, {
    fetch: guardedFetch,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });

  const send = transport.send.bind(transport);
  transport.send = (message, sendOptions) =>
    activeExchange.run(
      { id: isJSONRPCRequest(message) ? message.id : undefined, answered: false, prevalidated: 0 },
      () => send(message, sendOptions),
    );

  // The SDK invokes onmessage after decoding and before request dispatch or schema validation.
  transport.onmessage = (message) => {
    const active = activeExchange.getStore();
    if (active && active.prevalidated > 0) active.prevalidated--;
    else validateMessage(message);
    if (isResponseEnvelope(message)) active?.finish?.();
  };
  return transport;
}
