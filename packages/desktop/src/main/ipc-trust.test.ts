import { describe, expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({ ipcMain: { handle: rs.fn() } }));

import { ipcMain } from "electron";
import { registerLocaleHandler } from "./locale";
import { isInstanceSender, isTrustedSender } from "./ipc-trust";

function from(url: string | undefined) {
  return { senderFrame: url === undefined ? null : { url } } as Parameters<
    typeof isTrustedSender
  >[0];
}

describe("isTrustedSender", () => {
  it("trusts only the app's own file: pages", () => {
    expect(isTrustedSender(from("file:///Applications/Rome.app/settings.html"))).toBe(true);
    expect(isTrustedSender(from("https://ray.romeos.cc/chat"))).toBe(false);
    expect(isTrustedSender(from("http://127.0.0.1:47823/"))).toBe(false);
    expect(isTrustedSender(from(""))).toBe(false);
    expect(isTrustedSender(from(undefined))).toBe(false);
  });
});

describe("isInstanceSender", () => {
  const frame = (url: string, parent: unknown = null) => ({ senderFrame: { url, parent } });
  const origin = "https://ray.romeos.cc";

  it("trusts the top frame of the Rome this launch opened", () => {
    expect(isInstanceSender(frame("https://ray.romeos.cc/settings/devices"), origin)).toBe(true);
  });

  it("refuses other origins, frames inside the page, and a launch with no Rome", () => {
    expect(isInstanceSender(frame("https://accounts.google.com/o/oauth2"), origin)).toBe(false);
    expect(isInstanceSender(frame("https://ray.romeos.cc.evil.example/"), origin)).toBe(false);
    expect(isInstanceSender(frame("https://ray.romeos.cc/apps/x", {}), origin)).toBe(false);
    expect(isInstanceSender(frame("https://ray.romeos.cc/"), null)).toBe(false);
    expect(isInstanceSender({ senderFrame: null }, origin)).toBe(false);
  });
});

it("accepts locale writes only from the current instance's top frame and validates the input", () => {
  let active = "https://ray.romeos.cc";
  const setPreference = rs.fn();
  registerLocaleHandler(() => active, setPreference);
  const [channel, update] = rs.mocked(ipcMain.handle).mock.calls.at(-1)!;
  expect(channel).toBe("locale:setAppPreference");
  const sender = (url: string, parent: unknown = null) =>
    ({ senderFrame: { url, parent } }) as Parameters<typeof update>[0];

  update(sender(active), "zh-TW");
  update(sender(active), null);
  update(sender(active), "en");
  expect(() => update(sender(active), [])).toThrow();
  expect(() => update(sender(active), "x".repeat(65))).toThrow();
  expect(() => update(sender(active), "")).toThrow();
  expect(() => update(sender(active, {}), "ja")).toThrow("not available");
  expect(() => update(sender("file:///Rome.app/audit.html"), "ja")).toThrow("not available");
  active = "https://other.romeos.cc";
  expect(() => update(sender("https://ray.romeos.cc"), "ja")).toThrow("not available");
  update(sender(active), "ja");
  expect(setPreference.mock.calls).toEqual([["zh-TW"], [null], ["en"], ["ja"]]);
});

it("accepts the guide's language picker only from the app's own pages", () => {
  const setPreference = rs.fn();
  registerLocaleHandler(() => "https://ray.romeos.cc", setPreference);
  const [, pick] = rs
    .mocked(ipcMain.handle)
    .mock.calls.filter(([channel]) => channel === "locale:set")
    .at(-1)!;
  const sender = (url: string) =>
    ({ senderFrame: { url, parent: null } }) as Parameters<typeof pick>[0];
  pick(sender("file:///Rome.app/onboarding.html"), "zh-Hant");
  expect(() => pick(sender("https://ray.romeos.cc/"), "ja")).toThrow("not available");
  expect(() => pick(sender("file:///Rome.app/onboarding.html"), 3)).toThrow();
  expect(setPreference.mock.calls).toEqual([["zh-Hant"]]);
});
