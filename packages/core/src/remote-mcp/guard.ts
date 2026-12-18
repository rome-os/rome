import { remoteFetch } from "./transport.js";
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
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

export function remoteClient() {
  return new Client(
    { name: "Rome", version: "1.0" },
    {
      jsonSchemaValidator: {
        // Compile only the called tool's schema. Unrelated tools can reuse a schema id.
        getValidator<T>(schema: JsonSchemaType) {
          const json = JSON.stringify(schema, (key, value) => {
            if (
              key === "patternProperties" ||
              (key === "pattern" && typeof value === "string") ||
              (key === "$async" && value)
            )
              throw new Error("Unsupported MCP schema");
            return value;
          });
          if (Buffer.byteLength(json) > 32768) throw new Error("MCP output schema too large");
          return (input: unknown) => new AjvJsonSchemaValidator().getValidator<T>(schema)(input);
        },
      },
    },
  );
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
    if (
      (isJSONRPCRequest(message) && --requests < 0) ||
      ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
        typeof message.id !== "number") ||
      !bounded(message)
    ) {
      void transport.close();
      throw new Error("Invalid or oversized MCP exchange");
    }
  };
  return transport;
}
