import { checkWidgetUi } from "@rome-os/app-runtime";
import { locationCardUi } from "@rome/api-types/location-card";
import { describe, expect, it } from "@rstest/core";
import { connectCardToolOutput } from "../connections/connect-card.js";
import {
  connectCardRequest,
  connectCardUiFromProps,
  type ConnectServiceSources,
} from "../core/connect-service-tool.js";
import type { Ability, Device } from "../devices/devices.js";
import { deviceKinds } from "./connect-card.js";

const phone = (id: string, ...abilities: Ability[]): Device => ({ id, name: "iPhone", abilities });

/** What `connect_service` hands back for `kind`, where a card shows or not. */
async function toolOutput(
  kind: string,
  widgetsShow: boolean,
  sources: ConnectServiceSources = {},
): Promise<unknown> {
  const request = await connectCardRequest({ kind }, sources);
  if (request.status === "refused") throw new Error(request.error);
  return connectCardToolOutput(request, widgetsShow);
}

/** The same for a device kind, in the guardian's `language`. */
function deviceOutput(ability: Ability, widgetsShow: boolean, language?: string | null) {
  return toolOutput(ability.id, widgetsShow, {
    devices: async () => [phone("dev-1", ability)],
    language: async () => language ?? null,
  });
}

describe("connect_service for a device kind", () => {
  const ability = (id: string, title: string, on = false, summary?: string): Ability => ({
    id,
    title,
    on,
    ...(summary ? { summary } : {}),
  });

  it("takes its device kinds from what devices reported, each once, never an OAuth kind's name", () => {
    const kinds = deviceKinds([
      phone(
        "dev-1",
        ability("apple_health", "Apple Health"),
        ability("sketchpad", "Sketchpad"),
        ability("github", "Not GitHub"),
      ),
      phone("dev-2", ability("apple_health", "Apple Health", true)),
    ]);
    expect(kinds.map(({ kind, label }) => [kind, label])).toEqual([
      ["apple_health", "Apple Health"],
      ["sketchpad", "Sketchpad"],
    ]);
  });

  it("keeps a kind's words when devices turn it on or off, or are listed in another order", () => {
    const summaryOf = (first: boolean, second: boolean) => {
      const devices = [
        phone("dev-1", ability("device", "Device", first)),
        phone("dev-2", ability("device", "Device", second, "Reads this phone's battery.")),
        phone("dev-3", ability("device", "Device", true, "Reads this phone's network.")),
      ];
      return [devices, [...devices].reverse()].map((list) => deviceKinds(list)[0]?.summary);
    };
    const words = "Reads this phone's battery.";
    expect(summaryOf(true, false)).toEqual([words, words]);
    expect(summaryOf(false, true)).toEqual([words, words]);
  });

  it("takes a device kind by its id or name, and lists it among the kinds when refusing", async () => {
    const devices = async () => [phone("dev-1", ability("apple_health", "Apple Health"))];
    for (const kind of ["apple_health", "apple health"])
      expect(await connectCardRequest({ kind }, { devices })).toMatchObject({
        status: "card",
        props: { kind: "apple_health" },
      });
    expect(await connectCardRequest({ kind: "location" }, { devices })).toEqual({
      status: "refused",
      error: expect.stringContaining('"apple_health"'),
    });
  });

  it("shows a card every reader can draw, whose events say the kind is a device's", async () => {
    const device = ability("apple_health", "Apple Health");
    expect(await deviceOutput(device, true)).toMatchObject({
      pendingInteraction: true,
      render: {
        componentId: "connect-card",
        props: { kind: "apple_health", label: "Apple Health", device: true },
      },
    });
    const ui = connectCardUiFromProps({
      kind: "apple_health",
      label: "Apple Health",
      device: true,
    });
    expect(ui && checkWidgetUi(ui)).toEqual([]);
    expect(JSON.stringify(ui)).toContain('"context":{"kind":"apple_health","device":true}');
    // A card stored before devices declared their words: the generic line.
    const texts = (ui?.components ?? []).flatMap((c) => ("text" in c ? [c.text] : []));
    expect(texts).toEqual([
      "Apple Health",
      { path: "/romeStrings/deviceConnectNote" },
      { path: "/romeStrings/notNow" },
      { path: "/romeStrings/connect" },
    ]);
    // An app that does not know these words draws the English the card carries.
    expect(ui?.data).toEqual({
      romeStrings: {
        deviceConnectNote: "So your Rome can read the data you allow.",
        notNow: "Not now",
        connect: "Connect",
      },
    });
    expect(await deviceOutput(device, false)).toContain("Rome app");
  });

  it("words the card as the capability's page does, in the guardian's language where the device has it", async () => {
    const device = {
      id: "apple_calendar",
      title: "Calendar",
      on: false,
      icon: "calendar",
      summary: "Your Rome reads your calendars.",
      labels: {
        en: { title: "Calendar", summary: "Your Rome reads your calendars." },
        "zh-CN": { title: "日历", summary: "你的 Rome 会读取你的日历。" },
      },
    };
    const props = async (language: string | null) =>
      (
        (await deviceOutput(device, true, language)) as {
          render: { props: Record<string, unknown> };
        }
      ).render.props;
    expect(await props("zh-CN")).toMatchObject({
      title: "日历",
      summary: "你的 Rome 会读取你的日历。",
    });
    // A device without Traditional words gives Traditional Chinese its Simplified ones.
    expect(await props("zh-TW")).toMatchObject({ title: "日历" });
    expect(await props("ja")).toMatchObject({
      title: "Calendar",
      summary: "Your Rome reads your calendars.",
    });
    expect(await props(null)).toMatchObject({ title: "Calendar" });
    const ui = connectCardUiFromProps(await props("zh-CN"));
    expect(ui && checkWidgetUi(ui)).toEqual([]);
    const texts = (ui?.components ?? []).flatMap((c) => ("text" in c ? [c.text] : []));
    expect(texts.slice(0, 2)).toEqual(["日历", "你的 Rome 会读取你的日历。"]);
    expect(ui?.components.find((c) => c.id === "title")).toMatchObject({ icon: "calendar" });
    // A name no reader draws leaves the title without one.
    const odd = connectCardUiFromProps({ ...(await props("en")), icon: "rocket" });
    expect(odd && checkWidgetUi(odd)).toEqual([]);
    expect(odd?.components.find((c) => c.id === "title")).not.toHaveProperty("icon");
  });

  it("is one family with the share-location card: the same parts, in the same order", () => {
    const connect = connectCardUiFromProps({
      kind: "apple_health",
      label: "Apple Health",
      title: "Apple Health",
      icon: "heart",
      device: true,
    });
    const location = locationCardUi("To find coffee near you");
    const shape = (ui: typeof location | null) =>
      ui?.components.map((c) => [c.id, c.component, "variant" in c ? c.variant : undefined]);
    expect(shape(connect)).toEqual(shape(location));
    expect(location.components.find((c) => c.id === "title")).toMatchObject({
      icon: "map-pin",
      text: { path: "/romeStrings/shareLocationTitle" },
    });
    expect(location.data).toMatchObject({
      romeStrings: { shareLocationTitle: "Share your location?" },
    });
    expect(checkWidgetUi(location)).toEqual([]);
  });
});
