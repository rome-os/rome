import { describe, expect, it } from "@rstest/core";
import { REFUSED_ENV, REFUSED_SWITCHES, refusedLaunchSwitches } from "./launch-switches";

const switches =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

describe("refusedLaunchSwitches", () => {
  it.each(REFUSED_SWITCHES)("refuses a packaged build launched with --%s", (name) => {
    expect(refusedLaunchSwitches(true, switches(name))).toEqual([`--${name}`]);
  });

  it("names every refused switch the launch carried", () => {
    expect(
      refusedLaunchSwitches(true, switches("remote-debugging-port", "renderer-cmd-prefix")),
    ).toEqual(["--remote-debugging-port", "--renderer-cmd-prefix"]);
  });

  it.each(REFUSED_ENV)("refuses a packaged build launched with %s set", (name) => {
    expect(refusedLaunchSwitches(true, switches(), { [name]: "/tmp/keys" })).toEqual([name]);
  });

  it("lets a packaged build start without them", () => {
    expect(refusedLaunchSwitches(true, switches("app-shim-launch"))).toEqual([]);
  });

  it("leaves development builds every switch", () => {
    expect(
      refusedLaunchSwitches(false, switches(...REFUSED_SWITCHES), { SSLKEYLOGFILE: "/tmp/keys" }),
    ).toEqual([]);
  });
});
