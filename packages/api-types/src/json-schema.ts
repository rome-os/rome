// Checks a value against a JSON Schema in the version the schema declares. The
// schemas of connected services and devices are written by others, so every check of
// a call's arguments, on the server and in the dashboard, compiles them here.
// docs/design/connections.md#chosen

import { Ajv, type ErrorObject, type Options, type ValidateFunction } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";

/** By the declared `$schema`, without its scheme and its empty fragment. */
const VALIDATORS = new Map([
  ["json-schema.org/draft/2020-12/schema", Ajv2020],
  ["json-schema.org/draft/2019-09/schema", Ajv2019],
  ["json-schema.org/draft-07/schema", Ajv],
  // Draft-07 only added keywords to draft-06.
  ["json-schema.org/draft-06/schema", Ajv],
]);

export class UnsupportedSchemaVersion extends Error {
  constructor(declared: string) {
    super(
      `the schema declares the JSON Schema version "${declared.slice(0, 200)}", which Rome does not support. Rome supports 2020-12, 2019-09, draft-07 and draft-06`,
    );
    this.name = "UnsupportedSchemaVersion";
  }
}

/** A validator for `schema` by the version it declares, or by 2020-12 when it
 *  declares none, as MCP says. Throws {@link UnsupportedSchemaVersion} for another
 *  version, and Ajv's error for a schema that breaks the rules of its version. */
export function compileJsonSchema(schema: object, options: Options = {}): ValidateFunction {
  const { $schema: declared, ...rules } = schema as { $schema?: unknown };
  if (declared !== undefined && typeof declared !== "string")
    throw new Error("$schema must be a string");
  const Validator =
    declared === undefined
      ? Ajv2020
      : VALIDATORS.get(declared.replace(/^https?:\/\//, "").replace(/#$/, ""));
  if (!Validator) throw new UnsupportedSchemaVersion(String(declared));
  // An Ajv of its own, as one Ajv refuses a second schema with the same `$id`, such
  // as the same tool of another account. Without `$schema`, Ajv checks the schema by
  // the rules of its own version, and does not look up the spelling of the address.
  return new Validator({ allErrors: true, strict: false, ...options }).compile(rules);
}

/** What is wrong with the arguments, such as `args/limit must be integer`. */
export function argsErrorsText(errors: ErrorObject[] | null | undefined, separator = ", "): string {
  return (errors ?? [])
    .map(({ instancePath, message }) => `args${instancePath} ${message}`)
    .join(separator);
}
