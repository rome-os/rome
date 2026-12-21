// Seam under test: decide(), the grant's state machine. Each case is one
// cell of the table in actor/README.md: a state, a message, and the step it
// answers.

import { describe, expect, it } from "@rstest/core";
import { decide, type GrantStatus, initialStatus } from "./grant-machine.js";
import type { Credential } from "./types.js";

const cred: Credential = { material: { token: "old" }, expiresAt: new Date(10_000) };
const renewedCred: Credential = { material: { token: "new" }, expiresAt: "never" };
const commit = () => {};

const unauthorized: GrantStatus = { tag: "unauthorized" };
const broken: GrantStatus = { tag: "broken" };
const working: GrantStatus = { tag: "working", cred, gen: 1, renewedAfterRejection: false };
const renewedOnce: GrantStatus = { ...working, renewedAfterRejection: true };
const renewing: GrantStatus = { ...working, tag: "renewing", because: "due", task: 2 };
const FRESH = 9;

describe("decide: a grant", () => {
  it.each([
    unauthorized,
    working,
    renewing,
    broken,
  ])("from %o works on the new credential", (from) => {
    expect(decide(from, { type: "grant", cred: renewedCred, commit }, FRESH)).toEqual({
      write: { kind: "grant", commit },
      next: { tag: "working", cred: renewedCred, gen: FRESH, renewedAfterRejection: false },
      after: [{ do: "reconcile" }, { do: "syncCustody" }],
    });
  });
});

describe("decide: revoke and remove", () => {
  it("revokes a held grant after saving it", () => {
    expect(decide(renewing, { type: "revoke" }, FRESH)).toEqual({
      write: { kind: "revoked", inTx: undefined },
      next: unauthorized,
      after: [{ do: "reconcile" }, { do: "clearCustody" }],
    });
  });

  it("answers a revoke of no grant without a write", () => {
    expect(decide(unauthorized, { type: "revoke" }, FRESH)).toEqual({
      next: unauthorized,
      after: [],
    });
  });

  it.each([unauthorized, working, renewing, broken])("removes from %o", (from) => {
    expect(decide(from, { type: "remove" }, FRESH)).toEqual({
      write: { kind: "removed", inTx: undefined },
      next: unauthorized,
      after: [{ do: "teardown" }, { do: "clearCustody" }],
    });
  });
});

describe("decide: a renewal pass", () => {
  const due = { type: "tick" as const, now: new Date(9_000), withinMs: 5_000 };

  it("renews a credential that expires within the window", () => {
    expect(decide(working, due, FRESH)).toEqual({
      next: { ...working, tag: "renewing", because: "due", task: FRESH },
      after: [{ do: "renew", task: FRESH, cred }],
    });
  });

  it("leaves a credential that expires later alone", () => {
    expect(decide(working, { ...due, withinMs: 0 }, FRESH)).toBeNull();
  });

  it("renews a credential with an invalid expiry", () => {
    const odd = { ...working, cred: { ...cred, expiresAt: new Date(Number.NaN) } };
    expect(decide(odd, { ...due, withinMs: 0 }, FRESH)?.next).toMatchObject({ tag: "renewing" });
  });

  it.each([unauthorized, renewing, broken])("does nothing in %o", (from) => {
    expect(decide(from, due, FRESH)).toBeNull();
  });
});

describe("decide: a capability reports the credential rejected", () => {
  const rejected = { type: "rejected" as const, gen: 1, reason: "401" };

  it("renews the credential it reported", () => {
    expect(decide(working, rejected, FRESH)).toEqual({
      next: { ...working, tag: "renewing", because: "rejected", task: FRESH },
      after: [{ do: "renew", task: FRESH, cred }],
    });
  });

  it("drops a report about a credential since replaced", () => {
    expect(decide(working, { ...rejected, gen: 0 }, FRESH)).toBeNull();
    expect(decide(renewing, { ...rejected, gen: 0 }, FRESH)).toBeNull();
  });

  it("breaks a credential that a rejection already renewed", () => {
    expect(decide(renewedOnce, rejected, FRESH)).toEqual({
      write: { kind: "broken", reason: "credential rejected again: 401" },
      next: broken,
      after: [{ do: "reconcile" }, { do: "clearCustody" }],
    });
  });

  it("lets a running renewal answer it, without starting another", () => {
    expect(decide(renewing, rejected, FRESH)).toEqual({
      next: { ...renewing, because: "rejected" },
      after: [],
    });
  });

  it("breaks during a timed renewal once the one renewal is spent", () => {
    const spent = { ...renewing, renewedAfterRejection: true };
    expect(decide(spent, rejected, FRESH)?.next).toEqual(broken);
  });

  it.each([unauthorized, broken])("does nothing in %o", (from) => {
    expect(decide(from, rejected, FRESH)).toBeNull();
  });
});

describe("decide: a renewal's answer", () => {
  const answer = (a: Parameters<typeof decide>[1] & { type: "renewal" }) => a;
  const renewed = answer({
    type: "renewal",
    task: 2,
    answer: { kind: "renewed", credential: renewedCred },
  });

  it("saves and uses a renewed credential", () => {
    expect(decide(renewing, renewed, FRESH)).toEqual({
      write: { kind: "renewed", cred: renewedCred },
      next: { tag: "working", cred: renewedCred, gen: FRESH, renewedAfterRejection: false },
      after: [{ do: "reconcile" }, { do: "syncCustody" }],
    });
  });

  it("marks a credential a rejection asked for as its one renewal", () => {
    const step = decide({ ...renewing, because: "rejected" }, renewed, FRESH);
    expect(step?.next).toMatchObject({ tag: "working", renewedAfterRejection: true });
  });

  it.each([
    { kind: "fix" as const },
    { kind: "threw" as const, error: new Error("invalid_grant") },
  ])("breaks the grant when the platform refuses: %o", (refusal) => {
    const step = decide(renewing, { type: "renewal", task: 2, answer: refusal }, FRESH);
    expect(step).toMatchObject({ write: { kind: "broken" }, next: broken });
  });

  it("keeps the credential when the renewer could not ask", () => {
    const unavailable = { kind: "unavailable" as const, error: new Error("offline") };
    expect(decide(renewing, { type: "renewal", task: 2, answer: unavailable }, FRESH)).toEqual({
      next: working,
      after: [],
    });
  });

  it("drops an answer to a renewal no longer running", () => {
    expect(decide(renewing, { ...renewed, task: 1 }, FRESH)).toBeNull();
    expect(decide(working, renewed, FRESH)).toBeNull();
    expect(decide(unauthorized, renewed, FRESH)).toBeNull();
  });
});

describe("decide: rotated material and stop", () => {
  it("saves rotated material and keeps the credential's name", () => {
    const material = { token: "rotated" };
    expect(decide(renewing, { type: "rotated", material }, FRESH)).toEqual({
      write: { kind: "material", cred: { material, expiresAt: cred.expiresAt } },
      next: { ...renewing, cred: { material, expiresAt: cred.expiresAt } },
      after: [],
    });
  });

  it("ends a running renewal at a stop, keeping the grant", () => {
    expect(decide(renewing, { type: "stop" }, FRESH)).toEqual({ next: working, after: [] });
    expect(decide(working, { type: "stop" }, FRESH)).toBeNull();
  });
});

describe("initialStatus", () => {
  it("starts a held credential as working even once it has expired", () => {
    expect(initialStatus({ state: "authorized", credential: cred }, FRESH)).toEqual({
      tag: "working",
      cred,
      gen: FRESH,
      renewedAfterRejection: false,
    });
  });

  it("starts a degraded grant, or one with no credential, as broken", () => {
    expect(initialStatus({ state: "degraded", credential: cred }, FRESH)).toEqual(broken);
    expect(initialStatus({ state: "authorized" }, FRESH)).toEqual(broken);
  });
});
