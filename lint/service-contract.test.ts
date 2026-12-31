import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkServiceContract } from "./service-contract.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "service-contract-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function check(text: string, members: string[], type = "Service") {
  writeFileSync(join(root, "service.ts"), text);
  return checkServiceContract(root, { [type]: { file: "service.ts", members } });
}

describe("the contract of a service", () => {
  it("accepts the listed members, however the type is put together", () => {
    const text = `
      interface Named { id: string; renew(account: { broken: boolean }): void }
      interface Base { name?: string }
      interface Open extends Base { open(): void }
      export type Service = Named & ({ signIn: string; revoke?: undefined } | Open);
    `;
    expect(check(text, ["id", "renew", "name", "signIn", "revoke", "open"])).toEqual([]);
  });

  it.each([
    ["export interface Service { id: string; pulls: boolean }", "pulls"],
    [
      "interface Mail { pulls: boolean } export interface Service extends Mail { id: string }",
      "pulls",
    ],
    ["export type Service = { id: string } & { pulls(): boolean };", "pulls"],
    ["export interface Service { id: string } export interface Service { pulls: 1 }", "pulls"],
    ['import type { Mail } from "./mail.js"; export type Service = Mail & { id: 1 };', "...Mail"],
    ["export interface Service extends Partial<Mail> { id: string }", "...Partial<Mail>"],
  ])("refuses a new member in %s", (text, member) => {
    expect(check(text, ["id"])).toEqual([
      expect.stringContaining(`Service has a new member, ${member}.`),
    ]);
  });

  it("refuses a new member of an object that a member holds", () => {
    const text = "export interface Service { added?: Partial<{ host: string; open: boolean }> }";
    expect(check(text, ["added", "added.host"])).toEqual([
      expect.stringContaining("Service has a new member, added.open."),
    ]);
  });

  it("refuses a listed member and a listed type that are gone", () => {
    expect(check("export interface Service { id: string }", ["id", "pulls"])).toEqual([
      expect.stringContaining("Service has no pulls any more. Remove it"),
    ]);
    expect(check("export interface Other { id: string }", ["id"])).toEqual([
      expect.stringContaining("declares no Service. Remove it"),
    ]);
  });
});
