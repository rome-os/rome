import { isUuid } from "../frame.js";
import {
  COMPUTER_USE_PROTOCOL,
  isLease,
  isLeaseEndReason,
  isStopMark,
  type Lease,
  type LeaseEndReason,
} from "./contract.js";

export const JSON_LIMIT = 256 * 1024;
export const PNG_LIMIT = 8 * 1024 * 1024;
const DIMENSION_LIMIT = 2048;
const PIXEL_LIMIT = 2048 * 1536;
const VALUE_LIMIT = 16_384;
const PNG_IHDR = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/** The codes the helper answers with. */
const wireErrorCodes = [
  "invalid_frame",
  "frame_limit",
  "invalid_request",
  "upgrade_required",
  "method_unavailable",
  "not_admitted",
  "rate_limited",
  "switch_off",
  "stopped",
  "restarted",
  "needs_system_permission",
  "blocked_app",
  "capped",
  "busy",
  "lease_ended",
  "key_store_unavailable",
  "desktop_disabled",
  "console_unavailable",
  "accessibility_permission_required",
  "screen_recording_permission_required",
  "window_unavailable",
  "window_already_bound",
  "window_coordinate_out_of_bounds",
  "window_focus_unavailable",
  "window_occluded",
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
  "internal_error",
] as const;

type WireErrorCode = (typeof wireErrorCodes)[number];
export type ErrorCode =
  | WireErrorCode
  | "computer_use_unsupported_platform"
  | "computer_use_helper_missing"
  | "invalid_helper_bundle"
  | "unsafe_socket"
  | "helper_unavailable"
  | "connection_closed"
  | "request_timeout"
  | "request_aborted";

const wireErrors = new Set<unknown>(wireErrorCodes);

export interface WindowOccluder {
  pid: number;
  bundleId?: string;
  app: string;
  layer: number;
  window: number;
  bounds: [number, number, number, number];
}

export type MissingPermission = "accessibility" | "screen_recording";

/** Which program a version mismatch asks the person to update. */
export type UpdateTarget = "caller" | "helper";

/** The fields a helper failure carries besides its code. */
export interface ErrorDetails {
  missing?: MissingPermission[];
  guideOpened?: boolean;
  reason?: LeaseEndReason;
  retryAfterMs?: number;
  helperProtocol?: number;
  update?: UpdateTarget;
  occluder?: WindowOccluder;
}

export class ComputerUseError extends Error {
  constructor(
    readonly code: ErrorCode,
    options?: ErrorOptions & { details?: ErrorDetails },
  ) {
    super(code, options);
    this.name = "ComputerUseError";
    this.details = options?.details ?? {};
  }

  readonly details: ErrorDetails;
}

const actions = ["press", "set_value", "increment", "decrement"] as const;
type Action = (typeof actions)[number];
type Value = string | boolean | number;
const actionNames = new Set<unknown>(actions);

type AXAction = { element: string } & (
  | { action: "set_value"; value: Value }
  | { action: Exclude<Action, "set_value">; value?: never }
);

type Point = { x: number; y: number };
type Button = "left" | "right" | "middle";
type Modifiers = ("command" | "control" | "option" | "shift")[];
type InputAction =
  | ({ modifiers?: Modifiers } & (
      | ({ action: "click"; button?: Button; clickCount?: number } & Point)
      | ({ action: "move" } & Point)
      | ({ action: "drag"; toX: number; toY: number; button?: Button; steps?: number } & Point)
      | ({ action: "scroll"; deltaX: number; deltaY: number } & Point)
      | { action: "key_press"; key: string }
    ))
  | { action: "type_text"; text: string };

export type ActParams = { binding: string } & (AXAction | InputAction);

export interface ScreenshotDescriptor {
  mimeType: "image/png";
  width: number;
  height: number;
  bytes: number;
}

export interface WindowRecord {
  window: number;
  appName: string;
  bundleName: string;
  bundleId: string;
  title: string;
  bounds: [number, number, number, number];
}

interface TreeNode {
  ref: string;
  role: string;
  actions: Action[];
  children: TreeNode[];
  title?: string;
  description?: string;
  value?: Value;
  valueTruncated?: true;
}

export type CallerKind = "rome_app" | "cli" | "other";
export interface Caller {
  kind: CallerKind;
  version: string;
}

export interface HelperState {
  switch: boolean;
  allowAnyCaller: boolean;
  permissions: { accessibility: boolean; screenRecording: boolean };
  lease: "idle" | "active";
  stopMark: string;
}

export interface RequestParams {
  hello: { protocol: number; caller: Caller; locale?: string };
  state: undefined;
  set_switch: { on: boolean };
  allow_any_caller: { on: boolean };
  open_permission_guide: undefined;
  windows: { lease: Lease; application?: string };
  bind: { lease: Lease; window: number };
  unbind: { lease: Lease; binding: string };
  observe: { lease: Lease; binding: string; element?: string; screenshot?: boolean };
  act: { lease: Lease } & ActParams;
  release: { lease: Lease };
}

export interface Results {
  hello: {
    protocol: number;
    helperVersion: string;
    helperBuild: number;
    admitted: true;
    via: "rome_app" | "any_caller";
    stopMark: string;
  };
  state: HelperState;
  set_switch: HelperState | { switch: false };
  allow_any_caller: HelperState | { allowAnyCaller: false };
  open_permission_guide: { opened: boolean; missing: MissingPermission[] };
  windows: { windows: WindowRecord[] };
  bind: { binding: string; window: WindowRecord };
  unbind: { binding: string; released: true };
  observe: {
    binding: string;
    tree: TreeNode;
    truncated: boolean;
    refTTLms: number;
    screenshot?: ScreenshotDescriptor;
  };
  act: { binding: string; dispatched: true };
  release: { released: boolean };
}

export type Method = keyof RequestParams;
type Request<M extends Method> = {
  v: typeof COMPUTER_USE_PROTOCOL;
  id: string;
  method: M;
  params?: RequestParams[M];
};

export type HelperEvent =
  | { event: "stop_mark"; mark: string }
  | { event: "lease_ended"; chat: string; reason: LeaseEndReason };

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

function isMissing(value: unknown): value is MissingPermission[] {
  return (
    Array.isArray(value) &&
    value.length <= 2 &&
    new Set(value).size === value.length &&
    value.every((pane) => pane === "accessibility" || pane === "screen_recording")
  );
}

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

function isDelta(value: unknown): value is number {
  return isNumber(value) && Math.abs(value) <= 2000;
}

function isAct(value: unknown): boolean {
  if (!isObject(value) || !isUuid(value.binding)) return false;
  const { action, element, x, y, button, clickCount, toX, toY, steps, deltaX, deltaY, key, text } =
    value;
  if (actionNames.has(action)) {
    return (
      hasOnlyKeys(value, "binding", "action", "element", "value") &&
      isNonemptyString(element) &&
      (action === "set_value" ? isValue(value.value) : value.value === undefined)
    );
  }
  if (action === "type_text") {
    return (
      hasOnlyKeys(value, "binding", "action", "text") &&
      isNonemptyString(text) &&
      Buffer.byteLength(text) <= VALUE_LIMIT
    );
  }
  const names = value.modifiers;
  if (
    names !== undefined &&
    (!Array.isArray(names) ||
      names.length > 4 ||
      !names.every((name) => modifiers.has(name)) ||
      new Set(names).size !== names.length)
  )
    return false;
  const keys = ["binding", "action", "modifiers"];
  if (action === "key_press") return hasOnlyKeys(value, ...keys, "key") && isKey(key);
  if (!isNumber(x) || !isNumber(y)) return false;
  keys.push("x", "y");
  switch (action) {
    case "move":
      return hasOnlyKeys(value, ...keys);
    case "click":
      return (
        hasOnlyKeys(value, ...keys, "button", "clickCount") &&
        (button === undefined || buttons.has(button)) &&
        (clickCount === undefined || isPositiveInteger(clickCount, 3))
      );
    case "drag":
      return (
        hasOnlyKeys(value, ...keys, "toX", "toY", "button", "steps") &&
        isNumber(toX) &&
        isNumber(toY) &&
        (button === undefined || buttons.has(button)) &&
        (steps === undefined || isPositiveInteger(steps, 60))
      );
    case "scroll":
      return (
        hasOnlyKeys(value, ...keys, "deltaX", "deltaY") &&
        isDelta(deltaX) &&
        isDelta(deltaY) &&
        (Math.abs(deltaX) >= 0.5 || Math.abs(deltaY) >= 0.5)
      );
    default:
      return false;
  }
}

function isWindow(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { window, appName, bundleName, bundleId, title, bounds } = value;
  return (
    isWindowId(window) && [appName, bundleName, bundleId, title].every(isString) && isBounds(bounds)
  );
}

function isBounds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(isNumber) &&
    value[2] > 0 &&
    value[3] > 0
  );
}

function isWindowOccluder(value: unknown): value is WindowOccluder {
  if (!isObject(value)) return false;
  const { pid, bundleId, app, layer, window, bounds } = value;
  return (
    hasOnlyKeys(value, "pid", "bundleId", "app", "layer", "window", "bounds") &&
    isPid(pid) &&
    (bundleId === undefined || isNonemptyString(bundleId)) &&
    isNonemptyString(app) &&
    isNumber(layer) &&
    Number.isInteger(layer) &&
    layer >= -0x80000000 &&
    layer <= 0x7fffffff &&
    isWindowId(window) &&
    isBounds(bounds)
  );
}

function isTree(value: unknown): boolean {
  const nodes = [value];
  while (nodes.length) {
    const node = nodes.pop();
    if (
      !isObject(node) ||
      !isNonemptyString(node.ref) ||
      !isNonemptyString(node.role) ||
      !Array.isArray(node.actions) ||
      !node.actions.every((action) => actionNames.has(action)) ||
      !Array.isArray(node.children) ||
      (node.title !== undefined && !isString(node.title)) ||
      (node.description !== undefined && !isString(node.description)) ||
      (node.value !== undefined && !isValue(node.value)) ||
      (node.valueTruncated !== undefined && (node.valueTruncated !== true || !isString(node.value)))
    )
      return false;
    for (const child of node.children) nodes.push(child);
  }
  return true;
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

function isState(result: JsonObject): boolean {
  const { permissions } = result;
  return (
    typeof result.switch === "boolean" &&
    typeof result.allowAnyCaller === "boolean" &&
    isObject(permissions) &&
    typeof permissions.accessibility === "boolean" &&
    typeof permissions.screenRecording === "boolean" &&
    (result.lease === "idle" || result.lease === "active") &&
    isStopMark(result.stopMark)
  );
}

const resultValidators: Record<Method, (result: JsonObject) => boolean> = {
  hello: (result) =>
    Number.isInteger(result.protocol) &&
    isString(result.helperVersion) &&
    Number.isInteger(result.helperBuild) &&
    result.admitted === true &&
    (result.via === "rome_app" || result.via === "any_caller") &&
    isStopMark(result.stopMark),
  state: isState,
  set_switch: (result) => isState(result) || (hasOnlyKeys(result, "switch") && !result.switch),
  allow_any_caller: (result) =>
    isState(result) || (hasOnlyKeys(result, "allowAnyCaller") && result.allowAnyCaller === false),
  open_permission_guide: (result) =>
    typeof result.opened === "boolean" && isMissing(result.missing),
  windows: ({ windows }) => Array.isArray(windows) && windows.every(isWindow),
  bind: ({ binding, window }) => isUuid(binding) && isWindow(window),
  unbind: ({ binding, released }) => isUuid(binding) && released === true,
  observe: ({ binding, tree, truncated, refTTLms, screenshot }) =>
    isUuid(binding) &&
    isTree(tree) &&
    typeof truncated === "boolean" &&
    isPositiveInteger(refTTLms) &&
    (screenshot === undefined || isScreenshot(screenshot)),
  act: ({ binding, dispatched }) => isUuid(binding) && dispatched === true,
  release: ({ released }) => typeof released === "boolean",
};

function isCaller(value: unknown): value is Caller {
  return (
    isObject(value) &&
    hasOnlyKeys(value, "kind", "version") &&
    (value.kind === "rome_app" || value.kind === "cli" || value.kind === "other") &&
    isNonemptyString(value.version) &&
    value.version.length <= 64
  );
}

function leased(params: unknown, rest: (others: JsonObject) => boolean): boolean {
  if (!isObject(params) || !isLease(params.lease)) return false;
  const { lease: _lease, ...others } = params;
  return rest(others);
}

const switchParams = (params: unknown) =>
  isObject(params) && hasOnlyKeys(params, "on") && typeof params.on === "boolean";

const paramsValidators: Record<Method, (params: unknown) => boolean> = {
  hello: (params) =>
    isObject(params) &&
    hasOnlyKeys(params, "protocol", "caller", "locale") &&
    params.protocol === COMPUTER_USE_PROTOCOL &&
    isCaller(params.caller) &&
    (params.locale === undefined || isNonemptyString(params.locale)),
  state: (params) => params === undefined,
  set_switch: switchParams,
  allow_any_caller: switchParams,
  open_permission_guide: (params) => params === undefined,
  windows: (params) =>
    leased(
      params,
      (rest) =>
        hasOnlyKeys(rest, "application") &&
        (rest.application === undefined || isString(rest.application)),
    ),
  bind: (params) =>
    leased(params, (rest) => hasOnlyKeys(rest, "window") && isWindowId(rest.window)),
  unbind: (params) =>
    leased(params, (rest) => hasOnlyKeys(rest, "binding") && isUuid(rest.binding)),
  observe: (params) =>
    leased(
      params,
      (rest) =>
        hasOnlyKeys(rest, "binding", "element", "screenshot") &&
        isUuid(rest.binding) &&
        (rest.element === undefined || isNonemptyString(rest.element)) &&
        (rest.screenshot === undefined || typeof rest.screenshot === "boolean"),
    ),
  act: (params) => leased(params, isAct),
  release: (params) => leased(params, (rest) => Object.keys(rest).length === 0),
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
  if (!isId(id)) throw new ComputerUseError("invalid_request");
  requestParams(method, params);
  const v = COMPUTER_USE_PROTOCOL;
  return params === undefined ? { v, id, method } : { v, id, method, params };
}

function errorDetails(error: JsonObject, method?: Method): ErrorDetails | undefined {
  const { code: _code, missing, guideOpened, reason, retryAfterMs, helperProtocol, update } = error;
  const { occluder } = error;
  if (
    !hasOnlyKeys(
      error,
      "code",
      "missing",
      "guideOpened",
      "reason",
      "retryAfterMs",
      "helperProtocol",
      "update",
      "occluder",
    ) ||
    (missing !== undefined && !isMissing(missing)) ||
    (guideOpened !== undefined && typeof guideOpened !== "boolean") ||
    (reason !== undefined && !isLeaseEndReason(reason)) ||
    (retryAfterMs !== undefined && !(isNumber(retryAfterMs) && retryAfterMs >= 0)) ||
    (helperProtocol !== undefined && !Number.isInteger(helperProtocol)) ||
    (update !== undefined && update !== "caller" && update !== "helper") ||
    (occluder !== undefined &&
      !(method === "act" && error.code === "window_occluded" && isWindowOccluder(occluder)))
  )
    return;
  return Object.fromEntries(
    Object.entries(error).filter(([key]) => key !== "code"),
  ) as ErrorDetails;
}

export type Message =
  | { kind: "reply"; id: string; result: JsonObject }
  | { kind: "failure"; id: string | null; error: ComputerUseError }
  | { kind: "event"; event: HelperEvent };

/**
 * Reads one message from the helper. A message of another protocol becomes `upgrade_required`, and
 * so does a helper failure that says the versions differ. `method` names the request an id answers.
 */
export function parseMessage(message: JsonObject, method?: Method): Message {
  const { v, id, ok, result, error } = message;
  if (v !== COMPUTER_USE_PROTOCOL) {
    if (!Number.isInteger(v)) throw new ComputerUseError("invalid_frame");
    return {
      kind: "failure",
      id: isId(id) ? id : null,
      error: new ComputerUseError("upgrade_required", {
        details: { update: (v as number) < COMPUTER_USE_PROTOCOL ? "helper" : "caller" },
      }),
    };
  }
  if (typeof message.event === "string") {
    if (message.event === "stop_mark" && hasOnlyKeys(message, "v", "event", "mark")) {
      if (isStopMark(message.mark))
        return { kind: "event", event: { event: "stop_mark", mark: message.mark } };
    } else if (
      message.event === "lease_ended" &&
      hasOnlyKeys(message, "v", "event", "chat", "reason") &&
      isString(message.chat) &&
      isLeaseEndReason(message.reason)
    ) {
      return {
        kind: "event",
        event: { event: "lease_ended", chat: message.chat, reason: message.reason },
      };
    }
    throw new ComputerUseError("invalid_frame");
  }
  if (
    ok === false &&
    (isId(id) || id === null) &&
    hasOnlyKeys(message, "v", "id", "ok", "error") &&
    isObject(error) &&
    wireErrors.has(error.code)
  ) {
    const details = errorDetails(error, method);
    if (details) {
      if (error.code === "upgrade_required" && details.update === undefined)
        details.update = "caller";
      return {
        kind: "failure",
        id: id as string | null,
        error: new ComputerUseError(error.code as WireErrorCode, { details }),
      };
    }
  }
  if (
    ok === true &&
    isId(id) &&
    method &&
    hasOnlyKeys(message, "v", "id", "ok", "result") &&
    isObject(result) &&
    (method === "observe" || !Object.hasOwn(result, "screenshot")) &&
    resultValidators[method](result)
  ) {
    return { kind: "reply", id, result };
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
      message.v === COMPUTER_USE_PROTOCOL &&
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
