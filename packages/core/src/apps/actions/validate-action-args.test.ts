import { describe, expect, it } from "@rstest/core";
import { z } from "zod";
import { validateActionArgs } from "./validate-action-args.js";

/** The input schema `defineAction` emits for a zod schema. */
function emittedSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return inputSchema;
}

describe("validateActionArgs", () => {
  it("accepts args that omit a field with a zod default, without filling it in", () => {
    // z.toJSONSchema lists a defaulted field under `required`, while the
    // action's own zod parse fills it in.
    const schema = emittedSchema(
      z.object({ script: z.string(), timeoutSeconds: z.number().int().default(60) }),
    );
    const args = { script: "ls" };

    expect(validateActionArgs("execute_root_script", args, schema)).toBeNull();
    expect(args).toEqual({ script: "ls" });
  });

  it("rejects args missing a required field that has no default", () => {
    const schema = emittedSchema(
      z.object({ script: z.string(), timeoutSeconds: z.number().int().default(60) }),
    );

    expect(validateActionArgs("execute_root_script", {}, schema)).toMatch(
      /args do not satisfy the input schema for action "execute_root_script": .*script/,
    );
  });

  it("rejects an unknown key when the schema forbids extra properties", () => {
    const schema = emittedSchema(z.object({ agentName: z.string() }));

    expect(validateActionArgs("summon", { agentName: "main", extra: 1 }, schema)).toMatch(
      /must NOT have the property "extra"/,
    );
  });

  it("does not require __triggerPayload, which the engine injects on every fire", () => {
    // Shape of code-review's pr-webhook schema: a hand-written JSON schema.
    const schema = {
      type: "object",
      properties: {
        githubEvent: { type: "string" },
        __triggerPayload: { type: "object" },
      },
      required: ["githubEvent", "__triggerPayload"],
    };

    expect(validateActionArgs("pr-webhook", { githubEvent: "pull_request" }, schema)).toBeNull();
    expect(schema.required).toEqual(["githubEvent", "__triggerPayload"]);
    expect(validateActionArgs("pr-webhook", {}, schema)).toMatch(/githubEvent/);
  });

  it("does not require __triggerPayload declared through zod", () => {
    const schema = emittedSchema(
      z.object({ githubEvent: z.string(), __triggerPayload: z.record(z.string(), z.unknown()) }),
    );

    expect(validateActionArgs("pr-webhook", { githubEvent: "push" }, schema)).toBeNull();
  });

  it("checks two schemas of one $id, each by its own rules", () => {
    // Two accounts of one service, or one account whose tools are read again.
    const taking = (name: string) => ({
      $id: "https://example.com/search.json",
      type: "object",
      properties: { [name]: { $ref: "#/$defs/text" } },
      required: [name],
      $defs: { text: { type: "string" } },
    });

    expect(validateActionArgs("search", { q: "a" }, taking("q"))).toBeNull();
    expect(validateActionArgs("search", { text: "a" }, taking("text"))).toBeNull();
    expect(validateActionArgs("search", { text: 1 }, taking("text"))).toMatch(/must be string/);
  });

  it("follows a schema that refers to itself", () => {
    const schema = {
      type: "object",
      properties: { name: { type: "string" }, child: { $ref: "#" } },
      required: ["name"],
    };

    expect(validateActionArgs("tree", { name: "a", child: { name: "b" } }, schema)).toBeNull();
    expect(validateActionArgs("tree", { name: "a", child: {} }, schema)).toMatch(/name/);
  });

  it("accepts any args when the action declares no schema", () => {
    expect(validateActionArgs("legacy", { anything: true }, undefined)).toBeNull();
  });
});

describe("validateActionArgs, by the JSON Schema version a schema declares", () => {
  const pair = [{ type: "string" }, { type: "integer" }];
  /** A pair and nothing after it, as each version writes it. */
  const arrayItems = { type: "array", items: pair, additionalItems: false };
  const prefixItems = { type: "array", prefixItems: pair, items: false };
  const taking = ($schema: string | undefined, range: Record<string, unknown>) => ({
    ...($schema ? { $schema } : {}),
    type: "object",
    properties: { range },
    required: ["range"],
  });
  const check = (range: unknown[], schema: Record<string, unknown>) =>
    validateActionArgs("select", { range }, schema);

  it.each([
    [undefined, prefixItems],
    ["https://json-schema.org/draft/2020-12/schema", prefixItems],
    ["https://json-schema.org/draft/2020-12/schema#", prefixItems],
    ["https://json-schema.org/draft/2019-09/schema", arrayItems],
    ["http://json-schema.org/draft-07/schema#", arrayItems],
    ["http://json-schema.org/draft-07/schema", arrayItems],
    ["https://json-schema.org/draft-07/schema#", arrayItems],
    ["http://json-schema.org/draft-06/schema#", arrayItems],
  ])("reads the pair of a schema that declares %s", ($schema, range) => {
    const schema = taking($schema, range);

    expect(check(["a", 1], schema)).toBeNull();
    expect(check(["a", "b"], schema)).toMatch(/args\/range\/1 must be integer/);
    expect(check(["a", 1, 2], schema)).toMatch(/args\/range must NOT have more than 2 items/);
    expect(validateActionArgs("select", {}, schema)).toMatch(/args must have .*'range'/);
  });

  it("does not read one version's pair as another's", () => {
    // An array under `items` is an error in 2020-12, and draft-07 has no `prefixItems`.
    expect(check(["a", 1], taking(undefined, arrayItems))).toMatch(/invalid input schema/);
    expect(
      check(
        ["a", "b"],
        taking("http://json-schema.org/draft-07/schema#", { type: "array", prefixItems: pair }),
      ),
    ).toBeNull();
  });

  it.each([7, null])("refuses a schema that declares %s as its version", ($schema) => {
    expect(validateActionArgs("select", {}, { $schema, type: "object" })).toMatch(
      /invalid input schema \(\$schema must be a string\)/,
    );
  });

  it("follows the reference to the whole schema that only 2019-09 has", () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2019-09/schema",
      type: "object",
      properties: { name: { type: "string" }, child: { $recursiveRef: "#" } },
      required: ["name"],
    };

    expect(validateActionArgs("tree", { name: "a", child: { name: "b" } }, schema)).toBeNull();
    expect(validateActionArgs("tree", { name: "a", child: {} }, schema)).toMatch(/args\/child/);
  });

  it.each([
    "http://json-schema.org/draft-04/schema#",
    "https://example.com/our-own-schema",
  ])("names %s as a version Rome does not support", ($schema) => {
    const error = check(["a", 1], taking($schema, { type: "array" }));

    expect(error).toContain(`"${$schema}", which Rome does not support`);
    expect(error).toContain("Rome supports 2020-12, 2019-09, draft-07 and draft-06");
  });
});
