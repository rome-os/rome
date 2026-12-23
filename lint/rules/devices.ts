// Import rules for the devices module, packages/core/src/devices/. The rest of
// core knows devices only by devices/devices.ts, and only the wiring makes the
// implementation, through devices/index.ts. Tracked in rome-os/rome#4082.

import type { Import, ImportRule, ListedCrossing } from "../import-rules.js";

const DEVICES = "devices/";
const INTERFACE = "devices/devices.ts";
const TABLE = "db/schema/devices.ts";

/** What the implementation may import outside its folder. */
const FOUNDATION = ["db/", "lib/", "logger.ts", "telemetry.ts"];

/** Rome Node itself, which is about no device: its setup and its log console. */
const NODE_ITSELF = ["desktops/rome-node-provisioning.ts", "desktops/node-console-server.ts"];

/** The one place that joins an interface to its implementation. */
const isWiring = (path: string) => path === "index.ts" || path.startsWith("wiring/");
const isTest = (path: string) => /\.test\.tsx?$/.test(path) || path.startsWith("test/");
const inside = (path: string) => path.startsWith(DEVICES);

const file = (imp: Import) => (imp.kind === "file" ? imp.to : undefined);

export const deviceRules: ImportRule[] = [
  {
    name: "devices-used-by-interface",
    description: `Code outside ${DEVICES} knows devices only by ${INTERFACE}, type-only imports included. Only the wiring imports devices/index.ts, to make the implementation.`,
    rejects: (imp) => {
      const to = file(imp);
      if (to === undefined || !inside(to) || inside(imp.from) || isTest(imp.from)) return false;
      return to !== INTERFACE && !(to === "devices/index.ts" && isWiring(imp.from));
    },
  },
  {
    name: "devices-interface-stands-alone",
    description: `${INTERFACE} shows nothing of how it is done, so it imports no file and no package but effect.`,
    rejects: (imp) =>
      imp.from === INTERFACE && !(imp.kind === "package" && imp.specifier === "effect"),
  },
  {
    name: "devices-import-nothing-above",
    description: `Devices know neither connections nor whoever uses them, so a file in ${DEVICES} imports only its own folder, packages and ${FOUNDATION.join(", ")}.`,
    rejects: (imp) => {
      const to = file(imp);
      if (to === undefined || !inside(imp.from) || inside(to) || isTest(imp.from)) return false;
      // Shared packages, such as api-types, resolve outside src/.
      return !to.startsWith("../") && !FOUNDATION.some((path) => to.startsWith(path));
    },
  },
  {
    name: "connections-never-import-devices",
    description:
      "Connections and devices are two sources of tools that meet in the interface layer, so no file in connections/ imports devices/, its interface included.",
    rejects: (imp) => imp.from.startsWith("connections/") && inside(file(imp) ?? ""),
  },
  {
    name: "node-client-stays-in-devices",
    description: `Only ${DEVICES} talks to a device, so no other file imports the client of Rome Node. Setting up Rome Node and its log console are about no device, so ${NODE_ITSELF.join(" and ")} may.`,
    rejects: (imp) =>
      imp.kind === "package" &&
      imp.specifier === "@rome-os/node-core/client" &&
      !inside(imp.from) &&
      !NODE_ITSELF.includes(imp.from) &&
      !isTest(imp.from),
  },
  {
    name: "device-table-stays-in-devices",
    description: `Only ${DEVICES} reads and writes what devices report, so no other file imports ${TABLE}, db/schema.ts included: what that file exports, all of core can import.`,
    rejects: (imp) => file(imp) === TABLE && !inside(imp.from) && !isTest(imp.from),
  },
];

/** What only computers use today, and starting Rome Node. */
const STEP_2 = "#4082 step 2";

/** Crossings that remain until their ticket lands. */
export const deviceCrossings: ListedCrossing[] = [
  {
    rule: "devices-used-by-interface",
    from: "api/deps.ts",
    to: "devices/node-devices.ts",
    ticket: STEP_2,
    why: "A chat lists, makes and reads folders on a computer, and Settings starts Rome Node and shows its state and when each device was last used, through the node client's service.",
  },
  {
    rule: "node-client-stays-in-devices",
    from: "api/routes/devices.ts",
    to: "@rome-os/node-core/client",
    ticket: STEP_2,
    why: "The route that starts Rome Node tells its errors apart by the client's classes.",
  },
  {
    rule: "devices-used-by-interface",
    from: "index.ts",
    to: "devices/node-devices.ts",
    ticket: STEP_2,
    why: "It makes the node client's service, which chats' device folders and Settings still use.",
  },
];

/** A platform that code in `file` names, allowed until its ticket lands. */
export interface ListedPlatform {
  file: string;
  platform: string;
  ticket: string;
  why: string;
}

/** Every device is treated the same, so no code that uses one asks for its
 * platform. `pnpm lint:devices` checks it. */
export const listedPlatforms: ListedPlatform[] = ["macos", "windows", "linux", "win32"].map(
  (platform) => ({
    file: "webchat/device-folder.ts",
    platform,
    ticket: STEP_2,
    why: "Only computers have folders, and Rome Cloud's list does not say what a device can do, so a chat goes by the platform.",
  }),
);
