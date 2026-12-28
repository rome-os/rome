import { describe, expect, it } from "@rstest/core";
import { deviceLabel, deviceOfLink, linkPickedDevices } from "@rome/api-types/device-link";
import { findDeviceToken } from "@/components/chat/composer/use-device-mention";
// The phone apps read the same cases.
import cases from "../../../../tests/fixtures/device-mentions.json";

describe("linkPickedDevices", () => {
  it.each(cases)("$case", ({ text, picked, sent }) => {
    expect(linkPickedDevices(text, picked)).toBe(sent);
  });
});

describe("deviceOfLink", () => {
  it("reads the device's id, and nothing from another link", () => {
    expect(deviceOfLink("#rome-device=24674d86")).toBe("24674d86");
    expect(deviceOfLink("#rome-device=a%20b")).toBe("a b");
    expect(deviceOfLink("#rome-device=")).toBeNull();
    expect(deviceOfLink("#rome-device=%")).toBeNull();
    expect(deviceOfLink("#rome-task=24674d86")).toBeNull();
    expect(deviceOfLink(undefined)).toBeNull();
  });
});

describe("deviceLabel", () => {
  it("numbers a second device with one name, and keeps a device picked again", () => {
    const picked = [{ id: "a", label: "iPhone" }];
    expect(deviceLabel("iPhone", "b", picked)).toBe("iPhone (2)");
    expect(deviceLabel("iPhone", "a", picked)).toBe("iPhone");
  });

  it("drops what would end the link's text", () => {
    expect(deviceLabel("Ray's [old]\nMac", "a", [])).toBe("Ray's old Mac");
  });
});

describe("findDeviceToken", () => {
  const find = (text: string, picked: { id: string; label: string }[] = []) =>
    findDeviceToken(text, text.length, picked);

  it("finds an @ at the start, after a space and inside a sentence without spaces", () => {
    expect(find("@")).toEqual({ start: 0, query: "" });
    expect(find("on @mac")).toEqual({ start: 3, query: "mac" });
    expect(find("放到@mac")).toEqual({ start: 2, query: "mac" });
  });

  it("keeps a name with spaces in the query", () => {
    expect(find("@MacBook Pro")).toEqual({ start: 0, query: "MacBook Pro" });
  });

  it("finds none in a mail address, on another line, before a space or after a picked name", () => {
    expect(find("ray@mac")).toBeNull();
    expect(find("@mac\nmini")).toBeNull();
    expect(find("@ mac")).toBeNull();
    expect(find("@mac", [{ id: "a", label: "mac" }])).toBeNull();
    expect(find("@mac ", [{ id: "a", label: "mac" }])).toBeNull();
    expect(find("@macb", [{ id: "a", label: "mac" }])).toEqual({ start: 0, query: "macb" });
    expect(findDeviceToken("@mac", 0, [])).toBeNull();
  });
});
