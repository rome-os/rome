import { Effect } from "effect";
import { type Context, Hono } from "hono";
import { CallerConfigurationError, DaemonVersionError } from "@rome-os/node-core/client";
import {
  type DeviceFilesErrorCode,
  type DeviceFolderCreateErrorCode,
  type DeviceList,
  type DeviceManageErrorCode,
  deviceFolderCreateSchema,
  deviceRenameSchema,
} from "@rome/api-types/devices";
import type { NoAnswer, NotRun } from "../../devices/devices.js";
import { createFolder, listFolder } from "../../webchat/device-folder.js";
import type { ApiDeps } from "../deps.js";

const filesErrorStatus = {
  offline: 503,
  upgrade_required: 409,
  not_found: 404,
  not_a_directory: 400,
  permission_denied: 403,
  unavailable: 503,
} as const satisfies Record<DeviceFilesErrorCode, number>;

const createErrorStatus = {
  ...filesErrorStatus,
  already_exists: 409,
  invalid_name: 400,
} as const satisfies Record<DeviceFolderCreateErrorCode, number>;

/** One path segment a folder can be named: no separator, not `.` or `..`. */
function isFolderName(name: string): boolean {
  return name.trim() === name && name !== "." && name !== ".." && !/[\\/\0]/.test(name);
}

const manageErrorStatus = {
  device_not_found: 404,
  invalid_device_name: 400,
  unavailable: 503,
} as const satisfies Record<DeviceManageErrorCode, number>;

function manageErrorOf(failure: NotRun | NoAnswer): DeviceManageErrorCode {
  if (failure._tag === "NotRun" && failure.reason === "no_such_device") return "device_not_found";
  if (failure._tag === "NotRun" && failure.reason === "bad_arguments") return "invalid_device_name";
  return "unavailable";
}

async function answerChange(c: Context, change: Effect.Effect<void, NotRun | NoAnswer>) {
  const error = await Effect.runPromise(
    change.pipe(Effect.match({ onSuccess: () => undefined, onFailure: manageErrorOf })),
  );
  return error ? c.json({ error }, manageErrorStatus[error]) : c.body(null, 204);
}

export function devicesRoutes(deps: Pick<ApiDeps, "devices" | "nodeDevices">): Hono {
  const app = new Hono();
  app.get("/devices", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await deps.nodeDevices.getStatus());
  });
  // Names the device a routine runs on. While Rome Cloud is out of reach these
  // are the devices it listed last.
  app.get("/devices/list", async (c) => {
    c.header("Cache-Control", "no-store");
    const devices = await Effect.runPromise(deps.devices.list());
    return c.json({
      devices: devices.map(({ id, name, platform }) => ({ id, name, platform: platform ?? null })),
    } satisfies DeviceList);
  });
  // Backs the chat folder picker. Each call is one read-only fs.list on the device.
  // Entries whose name starts with a dot are left out unless `includeHidden=1`
  // asks for them, which marks each entry `hidden`: the picker hides them until
  // a search matches one.
  app.get("/devices/:deviceId/files", async (c) => {
    c.header("Cache-Control", "no-store");
    const result = await listFolder(
      deps.devices,
      c.req.param("deviceId"),
      c.req.query("path") || undefined,
    );
    if (!result.ok) return c.json({ error: result.code }, filesErrorStatus[result.code]);
    const includeHidden = c.req.query("includeHidden") === "1";
    const entries = includeHidden
      ? result.folder.entries.map((entry) => ({ ...entry, hidden: entry.name.startsWith(".") }))
      : result.folder.entries.filter((entry) => !entry.name.startsWith("."));
    return c.json({ ...result.folder, entries });
  });
  // The folder picker's "New folder". One fs.mkdir on the device, in a folder
  // the picker listed.
  app.post("/devices/:deviceId/folders", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = deviceFolderCreateSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success || !isFolderName(body.data.name))
      return c.json({ error: "invalid_name" }, 400);
    const result = await createFolder(
      deps.devices,
      c.req.param("deviceId"),
      body.data.parent,
      body.data.name,
    );
    if (!result.ok) return c.json({ error: result.code }, createErrorStatus[result.code]);
    return c.json({ path: result.path }, 201);
  });
  // Rename and remove change the account's device list in Rome Cloud. The
  // device itself is not contacted, so it may be offline.
  app.patch("/devices/:deviceId", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = deviceRenameSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_device_name" }, 400);
    return answerChange(c, deps.devices.rename(c.req.param("deviceId"), body.data.name));
  });
  app.delete("/devices/:deviceId", async (c) => {
    c.header("Cache-Control", "no-store");
    return answerChange(c, deps.devices.remove(c.req.param("deviceId")));
  });
  app.post("/devices/start", async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      await deps.nodeDevices.start();
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof CallerConfigurationError && error.code === "not_configured") {
        return c.json({ error: "not_configured" }, 409);
      }
      if (error instanceof DaemonVersionError) {
        return c.json({ error: "incompatible" }, 409);
      }
      return c.json({ error: "start_failed" }, 503);
    }
  });
  return app;
}
