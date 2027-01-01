import { describe, expect, it } from "@rstest/core";
import {
  deviceLink,
  deviceOfLink,
  plainDeviceLinks,
  sentDeviceLinks,
  splitDeviceLinks,
} from "@rome/api-types/device-link";
import { findDeviceToken } from "@/components/chat/composer/use-device-mention";
import { DeviceBlocks } from "@/lib/device-blocks";
// The phone apps read the same cases.
import cases from "../../../../tests/fixtures/device-mentions.json";

describe("the devices in a message", () => {
  it.each(cases)("$case", ({ text, parts, plain }) => {
    expect(splitDeviceLinks(text)).toEqual(parts);
    expect(plainDeviceLinks(text)).toBe(plain);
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

describe("deviceLink", () => {
  it("drops what would end the link's text", () => {
    expect(deviceLink({ id: "a b", name: "Ray's [old]\nMac" })).toBe(
      "[@Ray's old Mac](#rome-device=a%20b)",
    );
    expect(deviceLink({ id: "a", name: "[]" })).toBe("[@Device](#rome-device=a)");
  });
});

describe("sentDeviceLinks", () => {
  const mac = "[@Mac](#rome-device=a)";
  it("parts a device from a ! right before it, which would make it an image", () => {
    expect(sentDeviceLinks(`Use this!${mac} and that!!${mac}`)).toBe(
      `Use this! ${mac} and that!! ${mac}`,
    );
  });
  it("leaves any other text as it is", () => {
    for (const text of [`Use ${mac}!`, `Hi! ${mac}${mac}`, "![cat](cat.png)", "Hi!@Mac"]) {
      expect(sentDeviceLinks(text)).toBe(text);
    }
  });
});

describe("DeviceBlocks", () => {
  it.each(cases)("shows and gives back: $case", ({ text, parts }) => {
    const blocks = new DeviceBlocks();
    const shown = blocks.show(text);
    expect(blocks.links(shown)).toBe(text);
    expect(blocks.show(blocks.links(shown))).toBe(shown);
    expect(blocks.find(shown)).toHaveLength(
      parts.filter((part) => typeof part !== "string").length,
    );
  });

  it("tells devices with one name apart, and shows one device the same each time", () => {
    const blocks = new DeviceBlocks();
    const a = blocks.run({ id: "a", name: "Pixel" });
    expect(blocks.run({ id: "b", name: "Pixel" })).not.toBe(a);
    expect(blocks.run({ id: "a", name: "Pixel" })).toBe(a);
  });

  it("finds what is left of a run cut at any place, and no device in it", () => {
    const blocks = new DeviceBlocks();
    blocks.run({ id: "a", name: "Mac" });
    const run = blocks.run({ id: "b", name: "Mac 客厅" });
    for (let length = 2; length < run.length; length++) {
      const value = `on ${run.slice(0, length)}|`;
      expect(blocks.find(value)).toEqual([]);
      expect(blocks.remnant(value)).toEqual({ start: 3, end: 3 + length });
    }
    expect(blocks.remnant(`on ${run} and ${run}`)).toBeNull();
  });
});

describe("findDeviceToken", () => {
  const find = (text: string) => findDeviceToken(text, text.length);

  it("finds an @ at the start, after a space and inside a sentence without spaces", () => {
    expect(find("@")).toEqual({ start: 0, query: "" });
    expect(find("on @mac")).toEqual({ start: 3, query: "mac" });
    expect(find("放到@mac")).toEqual({ start: 2, query: "mac" });
  });

  it("keeps a name with spaces in the query", () => {
    expect(find("@MacBook Pro")).toEqual({ start: 0, query: "MacBook Pro" });
  });

  it("finds none in a mail address, on another line, before a space or after a picked device", () => {
    expect(find("ray@mac")).toBeNull();
    expect(find("@mac\nmini")).toBeNull();
    expect(find("@ mac")).toBeNull();
    expect(find(`@${new DeviceBlocks().run({ id: "a", name: "@mac" })}`)).toBeNull();
    expect(find(new DeviceBlocks().run({ id: "a", name: "@mac" }))).toBeNull();
    expect(findDeviceToken("@mac", 0)).toBeNull();
  });
});
