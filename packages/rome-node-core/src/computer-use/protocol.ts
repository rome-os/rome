import { createHmac, timingSafeEqual } from "node:crypto";
import { isUuid } from "../frame.js";

export const JSON_LIMIT = 256 * 1024;
export const PNG_LIMIT = 8 * 1024 * 1024;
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
  "accessibility_permission_required",
  "screen_recording_permission_required",
  "session_stopped",
  "busy",
  "window_unavailable",
  "window_already_bound",
  "window_in_use",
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
  "capture_ended",
  "capture_failed",
  "capture_limit",
  "internal_error",
] as const;

type WireErrorCode = (typeof wireErrorCodes)[number];
type ErrorCode =
  | WireErrorCode
  | "computer_use_unsupported_platform"
  | "computer_use_helper_missing"
  | "invalid_helper_bundle"
  | "socket_path_limit"
  | "unsafe_state_directory"
  | "socket_unavailable"
  | "startup_timeout"
  | "request_timeout"
  | "request_aborted"
  | "session_expired"
  | "too_many_sessions";

const wireErrors = new Set<unknown>(wireErrorCodes);

export interface WindowOccluder {
  pid: number;
  bundleId?: string;
  app: string;
  layer: number;
  window: number;
  bounds: [number, number, number, number];
}

export class ComputerUseError extends Error {
  readonly occluder?: WindowOccluder;

  constructor(
    readonly code: ErrorCode,
    options?: ErrorOptions & { occluder?: WindowOccluder },
  ) {
    super(code, options);
    this.name = "ComputerUseError";
    this.occluder = options?.occluder;
  }

  get retryable(): boolean {
    return this.code === "busy" || this.code === "request_timeout";
  }

  get actionOutcomeUnknown(): boolean {
    return this.code === "action_outcome_unknown";
  }
}

/** What an element in an observed tree offers: `click` presses it, `set_value` sets its value. */
const elementActions = ["click", "set_value"] as const;
type ElementAction = (typeof elementActions)[number];
type Value = string | boolean | number;
const elementActionNames = new Set<unknown>(elementActions);

type AXAction = { element: string } & (
  | { action: "set_value"; value: Value }
  | { action: "click"; value?: never }
);

type Point = { x: number; y: number };
type Button = "left" | "right" | "middle";
type Modifiers = ("command" | "control" | "option" | "shift")[];
type InputAction =
  | ({ modifiers?: Modifiers } & (
      | ({ action: "click"; button?: Button; clickCount?: number } & Point)
      | ({ action: "drag"; toX: number; toY: number; button?: Button; steps?: number } & Point)
      | ({ action: "scroll"; deltaX: number; deltaY: number } & Point)
      | { action: "key_press"; key: string }
    ))
  | { action: "type_text"; text: string };

export type ActParams = { binding: string } & (AXAction | InputAction);

type Locale = "en" | "ja" | "zh-Hans" | "zh-Hant";

interface HelperIdentity {
  instance: string;
  helperPid: number;
  helperProof: string;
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
  actions: ElementAction[];
  children: TreeNode[];
  title?: string;
  description?: string;
  value?: Value;
  valueTruncated?: true;
}

export type MissingPermission = "accessibility" | "screen_recording";
export type HelperAccess = { revision: number } & (
  | { status: "authorized" }
  | { status: "needs_system_permission"; missing: MissingPermission[]; guideOpened: boolean }
);

export interface RequestParams {
  hello: {
    sessionApi?: number;
    nonce: string;
    proof: string;
    locale?: string;
    includeAccess?: boolean;
  };
  access_status: { afterRevision: number } | undefined;
  open_permission_guide: undefined;
  windows: { application?: string } | undefined;
  bind: { window: number };
  unbind: { binding: string };
  observe: { binding: string; element?: string; screenshot?: boolean };
  act: ActParams;
}

export interface Results {
  hello: HelperIdentity & SessionGrant;
  access_status: HelperAccess;
  open_permission_guide: HelperAccess;
  windows: {
    windows: (WindowRecord & { ownership?: "free" | "mine" | "other"; binding?: string })[];
  };
  bind: { binding: string; window: WindowRecord };
  unbind: { binding: string; released: true };
  observe: {
    binding: string;
    tree: TreeNode;
    truncated: boolean;
    screenshot?: ScreenshotDescriptor;
  };
  act: { binding: string; dispatched: true };
}

export type Method = keyof RequestParams;
type Request<M extends Method> = { v: 1; id: string; method: M; params?: RequestParams[M] };
type Response<M extends Method> =
  | { v: 1; id: string; ok: true; result: Results[M] }
  | {
      v: 1;
      id: string | null;
      ok: false;
      error: { code: WireErrorCode; occluder?: WindowOccluder };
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

function decodeBase64(value: unknown, size = 32): Buffer | undefined {
  if (!isString(value) || value.length !== Math.ceil(size / 3) * 4) return;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === size && bytes.toString("base64") === value) return bytes;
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

function isDelta(value: unknown): value is number {
  return isNumber(value) && Math.abs(value) <= 2000;
}

function isAct(value: unknown): boolean {
  if (!isObject(value)) return false;
  const { action, element, x, y, button, clickCount, toX, toY, steps, deltaX, deltaY, key, text } =
    value;
  if (action === "set_value") {
    return (
      hasOnlyKeys(value, "binding", "action", "element", "value") &&
      isNonemptyString(element) &&
      isValue(value.value)
    );
  }
  if (action === "click" && element !== undefined) {
    return hasOnlyKeys(value, "binding", "action", "element") && isNonemptyString(element);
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
      !node.actions.every((action) => elementActionNames.has(action)) ||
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

function isHelperAccess(result: unknown): result is HelperAccess {
  if (!isObject(result)) return false;
  if (!isPositiveInteger(result.revision)) return false;
  if (result.status === "authorized") return hasOnlyKeys(result, "revision", "status");
  const { missing } = result;
  return (
    result.status === "needs_system_permission" &&
    hasOnlyKeys(result, "revision", "status", "missing", "guideOpened") &&
    typeof result.guideOpened === "boolean" &&
    Array.isArray(missing) &&
    missing.length > 0 &&
    missing.length <= 2 &&
    new Set(missing).size === missing.length &&
    missing.every((pane) => pane === "accessibility" || pane === "screen_recording")
  );
}

const resultValidators: Record<Method, (result: JsonObject) => boolean> = {
  hello: (result) =>
    hasOnlyKeys(result, "instance", "helperPid", "helperProof", "locale", "access", "sessionApi") &&
    (result.sessionApi === undefined || isPositiveInteger(result.sessionApi)) &&
    isUuid(result.instance) &&
    isPid(result.helperPid) &&
    !!decodeBase64(result.helperProof) &&
    locales.has(result.locale) &&
    (result.access === undefined || isHelperAccess(result.access)),
  access_status: isHelperAccess,
  open_permission_guide: isHelperAccess,
  windows: ({ windows }) =>
    Array.isArray(windows) &&
    windows.every(
      (w) =>
        isWindow(w) &&
        isObject(w) &&
        (w.ownership === "mine"
          ? isUuid(w.binding)
          : (w.ownership === undefined || w.ownership === "free" || w.ownership === "other") &&
            w.binding === undefined),
    ),
  bind: ({ binding, window }) => isUuid(binding) && isWindow(window),
  unbind: ({ binding, released }) => isUuid(binding) && released === true,
  observe: ({ binding, tree, truncated, screenshot }) =>
    isUuid(binding) &&
    isTree(tree) &&
    typeof truncated === "boolean" &&
    (screenshot === undefined || isScreenshot(screenshot)),
  act: ({ binding, dispatched }) => isUuid(binding) && dispatched === true,
};

type WindowMethod = "unbind" | "observe" | "act";
const windowShapes: Record<WindowMethod, (params: unknown) => boolean> = {
  unbind: (params) => isObject(params) && hasOnlyKeys(params, "binding"),
  observe: (params) =>
    isObject(params) &&
    hasOnlyKeys(params, "binding", "element", "screenshot") &&
    (params.element === undefined || isNonemptyString(params.element)) &&
    (params.screenshot === undefined || typeof params.screenshot === "boolean"),
  act: isAct,
};

export function sessionParams<M extends WindowMethod>(method: M, input: unknown): RequestParams[M] {
  if (!isObject(input) || !isId(input.session) || Object.hasOwn(input, "binding"))
    throw new ComputerUseError("invalid_request");
  const { session, ...fields } = input;
  const params = { ...fields, binding: session };
  if (!windowShapes[method](params)) throw new ComputerUseError("invalid_request");
  return params as RequestParams[M];
}

const paramsValidators: Record<Method, (params: unknown) => boolean> = {
  hello: (params) =>
    isObject(params) &&
    hasOnlyKeys(params, "nonce", "proof", "locale", "includeAccess", "sessionApi") &&
    (params.sessionApi === undefined || isPositiveInteger(params.sessionApi)) &&
    !!decodeBase64(params.nonce) &&
    !!decodeBase64(params.proof) &&
    (params.locale === undefined || isString(params.locale)) &&
    (params.includeAccess === undefined || typeof params.includeAccess === "boolean"),
  access_status: (params) =>
    params === undefined ||
    (isObject(params) &&
      hasOnlyKeys(params, "afterRevision") &&
      isPositiveInteger(params.afterRevision)),
  open_permission_guide: (params) => params === undefined,
  windows: (params) =>
    params === undefined ||
    (isObject(params) &&
      hasOnlyKeys(params, "application") &&
      (params.application === undefined || isString(params.application))),
  bind: (params) => isObject(params) && hasOnlyKeys(params, "window") && isWindowId(params.window),
  unbind: (p) => isObject(p) && isUuid(p.binding) && windowShapes.unbind(p),
  observe: (p) => isObject(p) && isUuid(p.binding) && windowShapes.observe(p),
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
    hasOnlyKeys(error, "code", "occluder") &&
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
    (method === "observe" || !Object.hasOwn(result, "screenshot")) &&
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

interface HandshakeContext {
  secret: Buffer;
  nonce: Buffer;
  hostPid: number;
}

type ProofRole = ["host"] | ["helper", helperPid: number, instance: string];

export function createProof(context: HandshakeContext, ...role: ProofRole): string {
  const { secret, nonce, hostPid } = context;
  const [name, helperPid, instance] = role;
  if (
    secret.length !== 32 ||
    nonce.length !== 32 ||
    !isPid(hostPid) ||
    (name === "helper" && (!isPid(helperPid) || !isUuid(instance)))
  ) {
    throw new ComputerUseError("authentication_failed");
  }
  const fields = ["rome-computer-use-v1", name, hostPid];
  const encodedNonce = nonce.toString("base64");
  if (name === "host") fields.push(encodedNonce);
  else fields.push(helperPid, encodedNonce, instance);
  return createHmac("sha256", secret).update(fields.join("\n")).digest("base64");
}

export function verifyProof(proof: string, context: HandshakeContext, ...role: ProofRole): boolean {
  const actual = decodeBase64(proof);
  return (
    actual !== undefined &&
    timingSafeEqual(actual, Buffer.from(createProof(context, ...role), "base64"))
  );
}
