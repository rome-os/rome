import { isBounds, isWindowOccluder, type WindowOccluder } from "./occluder.js";
export type { WindowOccluder } from "./occluder.js";
import { isUuid } from "../frame.js";

export const JSON_LIMIT = 256 * 1024;
export const PNG_LIMIT = 8 * 1024 * 1024;
export const MAX_WINDOW_BUDGET_MS = 60_000;
// A screenshot's longest edge fits a model's inline image limit, so the agent reads it as is.
const DIMENSION_LIMIT = 1568;
const PIXEL_LIMIT = 1568 * 1568;
const VALUE_LIMIT = 16_384;
const PNG_IHDR = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const wireErrorCodes = [
  "invalid_frame",
  "frame_limit",
  "invalid_request",
  "unsupported_version",
  "method_unavailable",
  "authentication_failed",
  "cancelled",
  "needs_system_permission",
  "permissions_expired",
  "connection_closed",
  "desktop_disabled",
  "console_unavailable",
  "security_prompt_active",
  "accessibility_permission_required",
  "screen_recording_permission_required",
  "session_stopped",
  "busy",
  "window_unavailable",
  "window_already_bound",
  "window_in_use",
  "app_in_use",
  "app_unavailable",
  "ambiguous_app",
  "window_coordinate_out_of_bounds",
  "window_focus_unavailable",
  "window_occluded",
  "app_blocked",
  "process_identity_changed",
  "binding_unavailable",
  "binding_not_found",
  "element_unavailable",
  "key_unavailable",
  "action_unavailable",
  "invalid_value",
  "action_rejected",
  "action_outcome_unknown",
  "capture_failed",
  "capture_limit",
  "restart_required",
  "queue_timeout",
  "request_timeout",
  "internal_error",
] as const;

type WireErrorCode = (typeof wireErrorCodes)[number];
type ErrorCode =
  | WireErrorCode
  | "computer_use_unsupported_platform"
  | "computer_use_helper_missing"
  | "startup_timeout"
  | "request_aborted"
  | "session_expired"
  | "too_many_sessions"
  | "device_sessions_full";

const wireErrors = new Set<unknown>(wireErrorCodes);

export class ComputerUseError extends Error {
  readonly completedSteps?: number;
  readonly occluder?: WindowOccluder;

  constructor(
    readonly code: ErrorCode,
    options?: ErrorOptions & { occluder?: WindowOccluder; completedSteps?: number },
  ) {
    super(code, options);
    this.name = "ComputerUseError";
    this.occluder = options?.occluder;
    this.completedSteps = options?.completedSteps;
  }

  get retryable(): boolean {
    return this.code === "busy" || this.code === "request_timeout";
  }

  get actionOutcomeUnknown(): boolean {
    return this.code === "action_outcome_unknown";
  }
}

type Value = string | boolean | number;
type Point = { x: number; y: number };
type Button = "left" | "right" | "middle";
type Modifiers = ("command" | "control" | "option" | "shift")[];
export type Step =
  | { type: "click"; element: number }
  | ({ type: "click"; button?: Button; clickCount?: number; modifiers?: Modifiers } & Point)
  | ({
      type: "drag";
      toX: number;
      toY: number;
      button?: Button;
      steps?: number;
      modifiers?: Modifiers;
    } & Point)
  | { type: "set_value"; element: number; value: Value }
  | { type: "perform"; element: number; action: string }
  | { type: "type_text"; text: string }
  | { type: "key_press"; key: string }
  | ({ type: "scroll"; direction: "up" | "down" | "left" | "right"; pages: number } & (
      | Point
      | { element: number }
    ));
export const SESSION_API = 8;
export type GetParams = { binding: string; window: number; element?: number; screenshot?: boolean };
export type ActParams = GetParams & { steps: Step[] };

type Locale = "en" | "ja" | "zh-Hans" | "zh-Hant";

interface HelperIdentity {
  instance: string;
  helperPid: number;
}

interface SessionGrant {
  sessionApi?: number;
  access?: HelperAccess;
  locale: Locale;
}

export interface ScreenshotDescriptor {
  mimeType: "image/png";
  width: number;
  height: number;
  bytes: number;
}

interface WindowRecord {
  focused?: true;
  window: number;
  appName: string;
  bundleName: string;
  bundleId: string;
  title: string;
  bounds: [number, number, number, number];
}

export type MissingPermission = "accessibility" | "screen_recording";
export type HelperAccess = { revision: number } & (
  | { status: "authorized" }
  | { status: "needs_system_permission"; missing: MissingPermission[] }
);

export interface RequestParams {
  hello: {
    sessionApi?: number;
    locale?: string;
    includeAccess?: boolean;
    promptCode?: boolean;
  };
  access_status: { afterRevision: number } | undefined;
  recheck_access: undefined;
  windows: { application?: string } | undefined;
  bind: { bundleId: string; instanceId?: string; windows?: number[] };
  readWindows: { binding: string; windows: number[]; requireAll: boolean };
  unbind: { binding: string };
  get: GetParams;
  act: ActParams;
}

export type AppWindow = Pick<WindowRecord, "window" | "title" | "focused">;
interface AppState {
  binding: string;
  window: WindowRecord;
  windows: AppWindow[];
  tree: string;
  truncated: boolean;
}

export interface Results {
  hello: HelperIdentity & SessionGrant;
  access_status: HelperAccess;
  recheck_access: HelperAccess;
  windows: {
    appBindings?: string[];
    windows: (WindowRecord & {
      instanceId?: string;
      ownership?: "free" | "mine" | "other";
      binding?: string;
    })[];
  };
  bind: {
    binding: string;
    bundleId: string;
    instanceId?: string;
    windows: (AppWindow & {
      tree?: string;
      truncated?: boolean;
      readError?: "window_unavailable" | "capture_failed" | "budget_exhausted";
    })[];
  };
  readWindows: Pick<Results["bind"], "binding" | "windows">;
  unbind: { binding: string; released: true };
  get: AppState & { screenshot?: ScreenshotDescriptor };
  act: AppState & {
    dispatched: true;
    completedSteps: number;
    settled: boolean;
    screenshot?: ScreenshotDescriptor;
  };
}

export type Method = keyof RequestParams;
type Request<M extends Method> = { v: 1; id: string; method: M; params?: RequestParams[M] };
type Response<M extends Method> =
  | { v: 1; id: string; ok: true; result: Results[M] }
  | {
      v: 1;
      id: string | null;
      ok: false;
      error: { code: WireErrorCode; occluder?: WindowOccluder; completedSteps?: number };
    };

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && !/[\uD800-\uDFFF]/u.test(value);
}

function isNonemptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

function isId(value: unknown): value is string {
  return isNonemptyString(value) && Buffer.byteLength(value) <= 64;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return isNumber(value) && Number.isInteger(value) && value >= 1 && value <= max;
}

function isPid(value: unknown): value is number {
  return isPositiveInteger(value, 0x7fffffff);
}

function isWindowId(value: unknown): value is number {
  return isPositiveInteger(value, 0xffffffff);
}

function isValue(value: unknown): value is Value {
  return (
    (isString(value) && Buffer.byteLength(value) <= VALUE_LIMIT) ||
    typeof value === "boolean" ||
    isNumber(value)
  );
}

function hasOnlyKeys(value: JsonObject, ...keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

const locales = new Set<unknown>(["en", "ja", "zh-Hans", "zh-Hant"]);

const buttons = new Set<unknown>(["left", "right", "middle"]);
const modifiers = new Set<unknown>(["command", "control", "option", "shift"]);
const namedKeys =
  /^(?:return|enter|tab|escape|backspace|delete|space|up|down|left|right|home|end|page_up|page_down|f(?:[1-9]|1[0-2]))$/i;
const graphemes = new Intl.Segmenter();

function isKey(value: unknown): boolean {
  return (
    isNonemptyString(value) &&
    (namedKeys.test(value) || (value.length <= 16 && [...graphemes.segment(value)].length === 1))
  );
}

function isShortcut(value: unknown): boolean {
  if (!isNonemptyString(value)) return false;
  if (value === "+") return true;
  const parts = value.endsWith("++") ? [...value.slice(0, -2).split("+"), "+"] : value.split("+");
  const key = parts.pop();
  const canonical = parts.map(
    (part) =>
      ({ cmd: "command", ctrl: "control", opt: "option" })[part.toLowerCase()] ??
      part.toLowerCase(),
  );
  return (
    isKey(key) &&
    canonical.every((name) => modifiers.has(name)) &&
    new Set(canonical).size === canonical.length
  );
}

function isStep(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { type, element, x, y, button, clickCount, toX, toY, steps, direction, pages, key, text } =
    value;
  switch (type) {
    case "perform":
      return (
        hasOnlyKeys(value, "type", "element", "action") &&
        isPositiveInteger(element) &&
        isNonemptyString(value.action) &&
        Buffer.byteLength(value.action) <= 256
      );
    case "set_value":
      return (
        hasOnlyKeys(value, "type", "element", "value") &&
        isPositiveInteger(element) &&
        isValue(value.value)
      );
    case "type_text":
      return (
        hasOnlyKeys(value, "type", "text") &&
        isNonemptyString(text) &&
        Buffer.byteLength(text) <= VALUE_LIMIT
      );
    case "key_press":
      return hasOnlyKeys(value, "type", "key") && isShortcut(key);
    case "scroll":
      return (
        isPositiveInteger(pages, 10) &&
        ["up", "down", "left", "right"].some((d) => d === direction) &&
        (element !== undefined
          ? hasOnlyKeys(value, "type", "element", "direction", "pages") &&
            isPositiveInteger(element)
          : hasOnlyKeys(value, "type", "x", "y", "direction", "pages") &&
            isNumber(x) &&
            isNumber(y))
      );
    case "click":
      if (element !== undefined)
        return hasOnlyKeys(value, "type", "element") && isPositiveInteger(element);
      break;
    case "drag":
      break;
    default:
      return false;
  }
  const names = value.modifiers;
  if (
    names !== undefined &&
    (!Array.isArray(names) ||
      !names.every((n) => modifiers.has(n)) ||
      new Set(names).size !== names.length)
  )
    return false;
  if (!isNumber(x) || !isNumber(y) || (button !== undefined && !buttons.has(button))) return false;
  const keys = ["type", "x", "y", "button", "modifiers"];
  return type === "click"
    ? hasOnlyKeys(value, ...keys, "clickCount") &&
        (clickCount === undefined || isPositiveInteger(clickCount, 3))
    : hasOnlyKeys(value, ...keys, "toX", "toY", "steps") &&
        isNumber(toX) &&
        isNumber(toY) &&
        (steps === undefined || isPositiveInteger(steps, 60));
}

function isTarget(value: unknown, act = false): boolean {
  return (
    isObject(value) &&
    hasOnlyKeys(value, "binding", "window", "element", "screenshot", ...(act ? ["steps"] : [])) &&
    isWindowId(value.window) &&
    (value.element === undefined || isPositiveInteger(value.element)) &&
    (value.screenshot === undefined || typeof value.screenshot === "boolean") &&
    (!act ||
      (Array.isArray(value.steps) &&
        value.steps.length > 0 &&
        value.steps.length <= 32 &&
        value.steps.every(isStep)))
  );
}

function isWindow(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { window, appName, bundleName, bundleId, title, bounds } = value;
  return (
    (value.focused === undefined || value.focused === true) &&
    isWindowId(window) &&
    [appName, bundleName, bundleId, title].every(isString) &&
    isBounds(bounds)
  );
}

function isTree(value: unknown): boolean {
  if (!isNonemptyString(value)) return false;
  const ids = new Set<number>();
  const sections = ["window", "menuBar", "popups"];
  let section = 0;
  for (const line of value.split("\n")) {
    if (line === sections[section]) {
      if (section === 0 && ids.size > 0) return false;
      section++;
      continue;
    }
    const match = /^ *(\d+) (\S+)/u.exec(line);
    if (!match) return false;
    const id = Number(match[1]);
    if (!isPositiveInteger(id) || ids.has(id)) return false;
    ids.add(id);
  }
  return ids.size > 0 && ids.size <= 96 && (section === 0 || section === sections.length);
}

function isScreenshot(value: unknown): value is ScreenshotDescriptor {
  if (!isObject(value)) return false;
  const { mimeType, width, height, bytes } = value;
  return (
    mimeType === "image/png" &&
    isPositiveInteger(width, DIMENSION_LIMIT) &&
    isPositiveInteger(height, DIMENSION_LIMIT) &&
    width * height <= PIXEL_LIMIT &&
    isPositiveInteger(bytes, PNG_LIMIT) &&
    bytes >= 33
  );
}

function isHelperAccess(result: unknown): result is HelperAccess {
  if (!isObject(result)) return false;
  if (!isPositiveInteger(result.revision)) return false;
  if (result.status === "authorized") return hasOnlyKeys(result, "revision", "status");
  const { missing } = result;
  return (
    result.status === "needs_system_permission" &&
    hasOnlyKeys(result, "revision", "status", "missing") &&
    Array.isArray(missing) &&
    missing.length > 0 &&
    missing.length <= 2 &&
    new Set(missing).size === missing.length &&
    missing.every((pane) => pane === "accessibility" || pane === "screen_recording")
  );
}

function isBundle(value: unknown): value is string {
  return isNonemptyString(value) && !/[\s\0]/u.test(value) && Buffer.byteLength(value) <= 256;
}

function isWindowList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= 64 &&
    value.every(isWindowId) &&
    new Set(value).size === value.length
  );
}

export function sessionId(input: unknown) {
  if (!isObject(input) || !hasOnlyKeys(input, "session") || !isId(input.session))
    throw new ComputerUseError("invalid_request");
  return input.session;
}

export type Revisions = Record<string, string>;

export function treeRequest(input: unknown) {
  if (!isObject(input)) throw new ComputerUseError("invalid_request");
  const { since, disableDiffing, ...params } = input;
  if (
    (disableDiffing !== undefined && typeof disableDiffing !== "boolean") ||
    (since !== undefined &&
      (!isObject(since) ||
        Object.keys(since).length > 64 ||
        !Object.entries(since).every(
          ([id, value]) => isWindowId(Number(id)) && String(Number(id)) === id && isId(value),
        )))
  )
    throw new ComputerUseError("invalid_request");
  return { params, since: (disableDiffing ? {} : since) as Revisions | undefined };
}

export function selectionParams(input: unknown) {
  if (
    !isObject(input) ||
    !hasOnlyKeys(input, "session", "windows") ||
    !isId(input.session) ||
    !isWindowList(input.windows)
  )
    throw new ComputerUseError("invalid_request");
  return { session: input.session, windows: input.windows };
}

function isAppWindows(windows: unknown, initial = false): boolean {
  return (
    Array.isArray(windows) &&
    windows.length <= 64 &&
    windows.every(
      (w) =>
        isObject(w) &&
        hasOnlyKeys(
          w,
          "window",
          "title",
          "focused",
          ...(initial ? ["tree", "truncated", "readError"] : []),
        ) &&
        (w.tree === undefined
          ? w.truncated === undefined &&
            (w.readError === undefined ||
              w.readError === "window_unavailable" ||
              w.readError === "capture_failed" ||
              w.readError === "budget_exhausted")
          : isTree(w.tree) && typeof w.truncated === "boolean" && w.readError === undefined) &&
        isWindowId(w.window) &&
        isString(w.title) &&
        (w.focused === undefined || w.focused === true),
    )
  );
}

function isState({ binding, window, tree, truncated, windows, screenshot }: JsonObject): boolean {
  return (
    isUuid(binding) &&
    isWindow(window) &&
    isTree(tree) &&
    typeof truncated === "boolean" &&
    isAppWindows(windows) &&
    (screenshot === undefined || isScreenshot(screenshot))
  );
}

const resultValidators: Record<Method, (result: JsonObject) => boolean> = {
  hello: (result) =>
    hasOnlyKeys(result, "instance", "helperPid", "locale", "access", "sessionApi") &&
    (result.sessionApi === undefined || isPositiveInteger(result.sessionApi)) &&
    isUuid(result.instance) &&
    isPid(result.helperPid) &&
    locales.has(result.locale) &&
    (result.access === undefined || isHelperAccess(result.access)),
  access_status: isHelperAccess,
  recheck_access: isHelperAccess,
  windows: ({ windows, appBindings }) =>
    (appBindings === undefined || (Array.isArray(appBindings) && appBindings.every(isUuid))) &&
    Array.isArray(windows) &&
    windows.every(
      (w) =>
        isWindow(w) &&
        isObject(w) &&
        (w.instanceId === undefined || isId(w.instanceId)) &&
        (w.ownership === "mine"
          ? isUuid(w.binding)
          : (w.ownership === undefined || w.ownership === "free" || w.ownership === "other") &&
            w.binding === undefined),
    ),
  bind: (result) =>
    hasOnlyKeys(result, "binding", "bundleId", "instanceId", "windows") &&
    isUuid(result.binding) &&
    isBundle(result.bundleId) &&
    (result.instanceId === undefined || isId(result.instanceId)) &&
    isAppWindows(result.windows, true),
  readWindows: (result) =>
    hasOnlyKeys(result, "binding", "windows") &&
    isUuid(result.binding) &&
    isAppWindows(result.windows, true),
  unbind: ({ binding, released }) => isUuid(binding) && released === true,
  get: isState,
  act: (result) =>
    isState(result) &&
    result.dispatched === true &&
    isPositiveInteger(result.completedSteps, 32) &&
    typeof result.settled === "boolean",
};

type WindowMethod = "unbind" | "get" | "act";
const windowShapes: Record<WindowMethod, (params: unknown) => boolean> = {
  unbind: (params) => isObject(params) && hasOnlyKeys(params, "binding"),
  get: (params) => isTarget(params),
  act: (params) => isTarget(params, true),
};

type DeviceParams<M extends WindowMethod> = Omit<RequestParams[M], "binding"> & {
  session: string;
};

export function sessionParams<M extends WindowMethod>(method: M, input: unknown): DeviceParams<M> {
  if (method === "unbind") return { session: sessionId(input) } as DeviceParams<M>;
  if (!isObject(input) || !isId(input.session)) throw new ComputerUseError("invalid_request");
  const { session, windowId, ...fields } = input;
  if (!isWindowId(windowId) || Object.hasOwn(fields, "binding") || Object.hasOwn(fields, "window"))
    throw new ComputerUseError("invalid_request");
  let params: JsonObject = { ...fields, window: windowId };
  if (method === "act" && Object.hasOwn(fields, "action")) {
    const { action, screenshot, ...args } = fields;
    if (Object.hasOwn(args, "type")) throw new ComputerUseError("invalid_request");
    const step =
      action === "perform"
        ? { type: action, action: args.name, element: args.element }
        : { type: action, ...args };
    if (action === "perform" && !hasOnlyKeys(args, "name", "element"))
      throw new ComputerUseError("invalid_request");
    params = { window: windowId, steps: [step], ...(screenshot !== undefined && { screenshot }) };
  }
  if (!windowShapes[method](params)) throw new ComputerUseError("invalid_request");
  return { ...params, session } as DeviceParams<M>;
}

const paramsValidators: Record<Method, (params: unknown) => boolean> = {
  hello: (params) =>
    isObject(params) &&
    hasOnlyKeys(params, "locale", "includeAccess", "promptCode", "sessionApi") &&
    (params.sessionApi === undefined || isPositiveInteger(params.sessionApi)) &&
    (params.locale === undefined || isString(params.locale)) &&
    (params.includeAccess === undefined || typeof params.includeAccess === "boolean") &&
    (params.promptCode === undefined || typeof params.promptCode === "boolean"),
  access_status: (params) =>
    params === undefined ||
    (isObject(params) &&
      hasOnlyKeys(params, "afterRevision") &&
      isPositiveInteger(params.afterRevision)),
  recheck_access: (params) => params === undefined,
  windows: (params) =>
    params === undefined ||
    (isObject(params) &&
      hasOnlyKeys(params, "application") &&
      (params.application === undefined || isString(params.application))),
  bind: (params) =>
    isObject(params) &&
    hasOnlyKeys(params, "bundleId", "instanceId", "windows") &&
    isBundle(params.bundleId) &&
    (params.instanceId === undefined || isId(params.instanceId)) &&
    (params.windows === undefined || isWindowList(params.windows)),
  readWindows: (p) =>
    isObject(p) &&
    hasOnlyKeys(p, "binding", "windows", "requireAll") &&
    isUuid(p.binding) &&
    isWindowList(p.windows) &&
    typeof p.requireAll === "boolean",
  unbind: (p) => isObject(p) && isUuid(p.binding) && windowShapes.unbind(p),
  get: (p) => isObject(p) && isUuid(p.binding) && windowShapes.get(p),
  act: (p) => isObject(p) && isUuid(p.binding) && windowShapes.act(p),
};

export function requestParams<M extends Method>(method: M, params: unknown): RequestParams[M] {
  if (!Object.hasOwn(paramsValidators, method) || !paramsValidators[method](params)) {
    throw new ComputerUseError("invalid_request");
  }
  return params as RequestParams[M];
}

export function makeRequest<M extends Method>(
  id: string,
  method: M,
  params: RequestParams[M],
): Request<M> {
  if (!isId(id)) {
    throw new ComputerUseError("invalid_request");
  }
  requestParams(method, params);
  return params === undefined ? { v: 1, id, method } : { v: 1, id, method, params };
}

export function parseResponse<M extends Method>(message: JsonObject, method?: M): Response<M> {
  const { v, id, ok, result, error } = message;
  if (
    v === 1 &&
    ok === false &&
    (isId(id) || id === null) &&
    hasOnlyKeys(message, "v", "id", "ok", "error") &&
    isObject(error) &&
    hasOnlyKeys(error, "code", "occluder", "completedSteps") &&
    (error.completedSteps === undefined ||
      (method === "act" &&
        Number.isInteger(error.completedSteps) &&
        isNumber(error.completedSteps) &&
        error.completedSteps >= 0 &&
        error.completedSteps <= 32)) &&
    wireErrors.has(error.code) &&
    (error.occluder === undefined ||
      (method === "act" && error.code === "window_occluded" && isWindowOccluder(error.occluder)))
  ) {
    return message as Response<M>;
  }
  if (
    v === 1 &&
    ok === true &&
    isId(id) &&
    method &&
    hasOnlyKeys(message, "v", "id", "ok", "result") &&
    isObject(result) &&
    (method === "get" || method === "act" || !Object.hasOwn(result, "screenshot")) &&
    resultValidators[method](result)
  ) {
    return message as Response<M>;
  }
  throw new ComputerUseError("invalid_frame");
}

export function screenshotFor(
  message: JsonObject,
  binaryLength: number,
): ScreenshotDescriptor | undefined {
  if (
    message.ok === true &&
    isObject(message.result) &&
    Object.hasOwn(message.result, "screenshot")
  ) {
    const screenshot = message.result.screenshot;
    if (
      message.v === 1 &&
      isId(message.id) &&
      hasOnlyKeys(message, "v", "id", "ok", "result") &&
      isScreenshot(screenshot) &&
      screenshot.bytes === binaryLength
    )
      return screenshot;
    throw new ComputerUseError("invalid_frame");
  }
  if (binaryLength !== 0) throw new ComputerUseError("invalid_frame");
}

export function checkPng(bytes: Buffer, { width, height }: ScreenshotDescriptor): void {
  if (
    !bytes.subarray(0, PNG_IHDR.length).equals(PNG_IHDR) ||
    bytes.readUInt32BE(16) !== width ||
    bytes.readUInt32BE(20) !== height
  ) {
    throw new ComputerUseError("invalid_frame");
  }
}
