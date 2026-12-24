/**
 * What the signup survey on the Cloud whoami account turns into. Pins that a
 * missing, partial or old-row survey reads as nothing rather than an error,
 * that free text stays on one line and is cut, and that the Concierge's input
 * carries facts only, with every value escaped.
 */
import { describe, expect, it } from "@rstest/core";
import { backgroundNote, connectRequest, readOnboardingSurvey } from "./cloud-onboarding.js";

const FULL = {
  professionalBackground: "design",
  professionalBackgroundOther: null,
  buildGoals: ["personal_tools", "  ", 7, "client work"],
  buildDescription: "  a   portfolio\nsite ",
  guardianName: " Mei ",
  agentName: "Kiki",
  watch: { gmail: true, github: false },
};

describe("readOnboardingSurvey", () => {
  it.each([
    undefined,
    {},
    { survey: null },
    { survey: "x" },
    { survey: [] },
    { survey: {} },
  ])("reads no survey from %j", (profile) => {
    expect(readOnboardingSurvey(profile as Record<string, unknown> | undefined)).toBeNull();
  });

  it("reads the answers, trimmed, with the profession in words", () => {
    expect(readOnboardingSurvey({ survey: FULL })).toEqual({
      guardianName: "Mei",
      agentName: "Kiki",
      profession: "Design",
      buildGoals: ["personal tools", "client work"],
      buildDescription: "a portfolio site",
      watch: ["gmail"],
    });
  });

  it("prefers the other-profession text, and reads an unknown profession as none", () => {
    const other = readOnboardingSurvey({
      survey: { professionalBackground: "other", professionalBackgroundOther: "Beekeeper" },
    });
    expect(other?.profession).toBe("Beekeeper");
    const unknown = readOnboardingSurvey({
      survey: { professionalBackground: "astronaut", guardianName: "Mei" },
    });
    expect(unknown?.profession).toBeNull();
  });

  it("reads an old row's nulls as empty", () => {
    expect(
      readOnboardingSurvey({
        survey: {
          professionalBackground: "student",
          guardianName: null,
          agentName: null,
          buildGoals: null,
          buildDescription: null,
          watch: null,
        },
      }),
    ).toEqual({
      guardianName: null,
      agentName: null,
      profession: "Student",
      buildGoals: [],
      buildDescription: null,
      watch: [],
    });
  });

  it("reads only a service chosen as exactly true", () => {
    expect(
      readOnboardingSurvey({ survey: { watch: { gmail: true, github: true } } })?.watch,
    ).toEqual(["gmail", "github"]);
    expect(
      readOnboardingSurvey({ survey: { guardianName: "Mei", watch: { gmail: "yes", github: 1 } } })
        ?.watch,
    ).toEqual([]);
  });

  it("cuts a long free-text answer", () => {
    const survey = readOnboardingSurvey({ survey: { buildDescription: "x".repeat(5000) } });
    expect(survey?.buildDescription).toHaveLength(600);
    expect(survey?.buildDescription?.endsWith("…")).toBe(true);
  });
});

describe("backgroundNote", () => {
  it("lists the fields that have an answer", () => {
    expect(backgroundNote(readOnboardingSurvey({ survey: FULL }))).toBe(
      [
        "- Profession: Design",
        "- Wants to build: personal tools, client work",
        "- In their words: a portfolio site",
      ].join("\n"),
    );
  });

  it("skips the empty fields", () => {
    expect(backgroundNote(readOnboardingSurvey({ survey: { buildDescription: "A reader" } }))).toBe(
      "- In their words: A reader",
    );
  });

  it("is null when the survey told nothing, or there is none", () => {
    expect(backgroundNote(null)).toBeNull();
    expect(backgroundNote(readOnboardingSurvey({ survey: { guardianName: "Mei" } }))).toBeNull();
  });
});

describe("connectRequest", () => {
  const watching = (watch: unknown) =>
    readOnboardingSurvey({ survey: { guardianName: "Mei", watch } });

  it.each([
    [{ gmail: true, github: true }, "Help me connect Gmail and GitHub."],
    [{ gmail: true }, "Help me connect Gmail."],
    [{ github: true }, "Help me connect GitHub."],
    [{ gmail: true, github: false }, "Help me connect Gmail."],
  ])("asks for %j as one plain sentence", (watch, text) => {
    expect(connectRequest(watching(watch))).toBe(text);
  });

  it.each([
    ["no flag set", { gmail: false, github: false }],
    ["an empty watch", {}],
    ["a null watch, as an old row has", null],
    ["flags that are not exactly true", { gmail: "yes", github: 1 }],
  ])("sends nothing for %s", (_, watch) => {
    expect(connectRequest(watching(watch))).toBeNull();
  });

  it("sends nothing without a survey", () => {
    expect(connectRequest(null)).toBeNull();
    expect(connectRequest(readOnboardingSurvey({}))).toBeNull();
  });

  it("carries nothing but the services: no name, profession or goals", () => {
    expect(connectRequest(readOnboardingSurvey({ survey: FULL }))).toBe("Help me connect Gmail.");
  });
});
