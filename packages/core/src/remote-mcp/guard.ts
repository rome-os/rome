import { remoteFetch, exchange } from "./transport.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  isJSONRPCErrorResponse,
} from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";

const prepared = new WeakMap<object, JsonSchemaValidator<unknown>>();
export function prepare(schema: object) {
  if (prepared.has(schema)) return;
  const invalid = () => {
    throw new Error("Unsupported MCP output schema");
  };
  if (Buffer.byteLength(JSON.stringify(schema)) > 32768) invalid();
  const children = ["items", "additionalProperties", "unevaluatedProperties", "if", "then", "else"];
  function check(node: unknown) {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("x-") || (key === "pattern" && "format" in node))
        Reflect.deleteProperty(node, key);
      else if (key === "properties") Object.values(value ?? {}).forEach(check);
      else if (children.includes(key)) check(value);
      else if (["anyOf", "oneOf", "allOf", "prefixItems"].includes(key) && Array.isArray(value))
        value.forEach(check);
      else if (
        !/^(type|description|title|\$comment|readOnly|writeOnly|deprecated|default|examples|enum|const|required|minimum|maximum|minLength|maxLength|minItems|maxItems|format|multipleOf|exclusiveMinimum|exclusiveMaximum|minProperties|maxProperties)$/.test(
          key,
        )
      )
        invalid();
    }
  }
  const { $id: _id, $schema, ...body } = structuredClone(schema) as JsonSchemaType;
  check(body);
  const standard = "https://json-schema.org/draft/2020-12/schema";
  const dialect = String($schema ?? standard).replace(/#$/, "");
  const Engine =
    dialect === standard
      ? Ajv2020
      : /^https?:\/\/json-schema.org\/draft-07\/schema$/.test(dialect)
        ? Ajv
        : invalid();
  const opts = { strict: false, strictSchema: true, ownProperties: true, validateFormats: false };
  const ajv = new Engine(opts);
  prepared.set(schema, new AjvJsonSchemaValidator(ajv).getValidator(body));
}

export function remoteClient() {
  const jsonSchemaValidator = {
    getValidator<T>(schema: JsonSchemaType) {
      return (input: unknown) => {
        prepare(schema);
        return (prepared.get(schema) as JsonSchemaValidator<T>)(input);
      };
    },
  };
  return new Client({ name: "Rome", version: "1.0" }, { jsonSchemaValidator });
}

export function remoteTransport(
  url: URL,
  options: Pick<StreamableHTTPClientTransportOptions, "fetch"> = {},
) {
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: options.fetch ?? remoteFetch,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  // One transport covers discovery and at most one call. Both share the same budgets.
  const send = transport.send.bind(transport);
  transport.send = (m, opts) =>
    exchange.run({ id: isJSONRPCRequest(m) ? m.id : undefined }, () => send(m, opts));
  let requests = 4;
  let entries = 32000;
  function bounded(value: unknown, depth = 0): boolean {
    if (--entries < 0 || depth > 48) return false;
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value))
      return value.length <= 512 && value.every((v) => bounded(v, depth + 1));
    for (const key in value)
      if (Object.hasOwn(value, key) && !bounded(Reflect.get(value, key), depth + 1)) return false;
    return true;
  }
  // The SDK calls this hook after decoding and before request dispatch or schema validation.
  transport.onmessage = (message) => {
    const response = isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message);
    const active = exchange.getStore();
    if (
      (isJSONRPCRequest(message) && --requests < 0) ||
      (response && message.id !== active?.id) ||
      !bounded(message)
    ) {
      void transport.close();
      throw new Error("Invalid or oversized MCP exchange");
    }
    if (response) active?.finish?.();
  };
  return transport;
}
