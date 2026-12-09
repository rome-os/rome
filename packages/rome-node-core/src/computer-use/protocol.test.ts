import { describe, expect, it } from "@rstest/core";
import { readFileSync } from "node:fs";
import { encodeFrame } from "./frames.js";
import { RELEASE_SIGNING_REQUIREMENT } from "./launch.js";
import {
  type Step,
  type ActParams,
  ComputerUseError,
  makeRequest,
  type Method,
  parseResponse,
  type RequestParams,
  requestParams,
  type Results,
} from "./protocol.js";

const binding = "0f8fad5b-d9cb-469f-a165-70867728950e";
const instance = "7C9E6679-7425-40DE-944B-E07FC1F90AE7";
const mac = Buffer.alloc(32, 0xff).toString("base64");
const window: Results["bind"]["window"] = {
  window: 7,
  appName: "Notes",
  bundleName: "Notes",
  bundleId: "com.apple.Notes",
  title: "",
  bounds: [-40, 10, 512, 384],
};
const tree = {
  ref: "r",
  role: "AXButton",
  actions: ["click"],
  children: [],
  title: "Next",
  value: false,
};

const params: RequestParams = {
  hello: {
    locale: "ja-JP",
    includeAccess: true,
    promptCode: true,
    sessionApi: 5,
    build: 4,
  },
  access_status: { afterRevision: 1 },
  open_permission_guide: undefined,
  windows: { application: "Notes" },
  bind: { window: 7 },
  unbind: { binding },
  observe: { binding, element: 1, screenshot: false },
  act: { binding, steps: [{ type: "click", element: 1 }] },
};

const results = {
  hello: { instance, helperPid: 123, locale: "ja", sessionApi: 5, build: 4 },
  access_status: { revision: 2, status: "authorized" },
  open_permission_guide: {
    revision: 1,
    status: "needs_system_permission",
    missing: ["screen_recording"],
    guideOpened: true,
  },
  windows: { windows: [window] },
  bind: { binding, window },
  unbind: { binding, released: true },
  observe: {
    binding,
    tree: '1 AXButton {"value":"long text","valueTruncated":true}',
    truncated: true,
  },
  act: { binding, dispatched: true, completedSteps: 1 },
};

const invalidParams = {
  hello: [
    { nonce: mac, proof: mac },
    { source: "Unverified" },
    { locale: 123 },
    { includeAccess: "true" },
    { promptCode: "true" },
    { paused: 1 },
    { consentMode: "session_only" },
    { scope: { scopeId: "chat" } },
    { build: 0 },
  ],
  access_status: [{}, { afterRevision: 0 }],
  open_permission_guide: [{}, null],
  windows: [{ application: 1 }, { other: "Notes" }],
  bind: [{ window: 0 }, { window: 2 ** 32 }, { window: 1.5 }],
  unbind: [{ binding: "wrong" }],
  observe: [{ binding: "root" }, { binding, screenshot: 1 }, { binding, element: "" }],
  act: [
    { ...params.act, element: "" },
    { ...params.act, action: "press" },
    { ...params.act, action: "increment" },
    { ...params.act, action: "decrement" },
    { binding, action: "move", x: 1, y: 2 },
    { ...params.act, actionId: instance },
    { ...params.act, value: null },
    { ...params.act, action: "set_value" },
    { ...params.act, action: "set_value", value: "🌱".repeat(4097) },
    { ...params.act, action: "set_value", value: Infinity },
  ],
} satisfies Record<Method, unknown[]>;

const invalidResults = {
  hello: [
    { ...results.hello, helperPid: -1 },
    { ...results.hello, access: { status: "authorized" } },
    { ...results.hello, instance: 123 },
    { ...results.hello, helperProof: mac },
    { ...results.hello, build: 0 },
    { ...results.hello, auth: "session" },
    { ...results.hello, locale: "ja-JP" },
    { ...results.hello, pid: 123, proof: mac },
    { ...results.hello, status: "challenge_required", challenge: mac },
  ],
  access_status: [
    { revision: 0, status: "authorized" },
    { ...results.open_permission_guide, missing: [] },
  ],
  open_permission_guide: [
    { ...results.open_permission_guide, missing: ["unknown"] },
    { ...results.open_permission_guide, guideOpened: 1 },
  ],
  windows: [
    { windows: [{ ...window, bounds: [0, 1, -2, 3] }] },
    { windows: [{ ...window, bundleId: 5 }] },
  ],
  bind: [
    { ...results.bind, binding: "not-uuid" },
    { ...results.bind, window: 7 },
  ],
  unbind: [{ binding, released: false }],
  observe: [
    { ...results.observe, truncated: 0 },
    { ...results.observe, tree: { ...tree, children: [{ ...tree, actions: ["press"] }] } },
    { ...results.observe, tree: { ...tree, actions: ["increment"] } },
    { ...results.observe, tree: { ...tree, value: {} } },
    { ...results.observe, tree: { ...tree, valueTruncated: true } },
    { ...results.observe, tree: { ...tree, value: "abc", valueTruncated: false } },
    { ...results.observe, screenshot: { mimeType: "image/jpeg", width: 1, height: 1, bytes: 33 } },
    // The longest edge stays within a model's inline image limit.
    {
      ...results.observe,
      screenshot: { mimeType: "image/png", width: 1569, height: 1, bytes: 33 },
    },
  ],
  act: [
    { ...results.act, dispatched: false },
    { ...results.act, binding: "" },
  ],
} satisfies Record<Method, unknown[]>;

describe("Computer Use v1 protocol", () => {
  it.each(Object.keys(params) as Method[])("validates %s requests and replies", (method) => {
    const request = makeRequest("1", method, params[method]);
    expect(request).toEqual(
      params[method] === undefined
        ? { v: 1, id: "1", method }
        : { v: 1, id: "1", method, params: params[method] },
    );
    for (const input of invalidParams[method]) {
      expect(() => makeRequest("1", method, input as never)).toThrow("invalid_request");
    }
    const message = { v: 1, id: "1", ok: true, result: results[method] };
    expect(parseResponse(message, method)).toEqual(message);
    for (const result of invalidResults[method]) {
      expect(() => parseResponse({ ...message, result }, method)).toThrow("invalid_frame");
    }
  });

  it("validates optional occluder metadata on window_occluded", () => {
    const legacy = { v: 1, id: "1", ok: false, error: { code: "window_occluded" } };
    const occluder = {
      pid: 123,
      app: "universalAccessAuthWarn",
      layer: 0,
      window: 18,
      bounds: [-200, 50, 120, 100],
    };
    expect(parseResponse(legacy, "act")).toEqual(legacy);
    for (const value of [
      occluder,
      { ...occluder, bundleId: "com.apple.universalAccessAuthWarn" },
    ]) {
      const reply = { ...legacy, error: { ...legacy.error, occluder: value } };
      expect(parseResponse(reply, "act")).toEqual(reply);
      expect(() => parseResponse(reply, "windows")).toThrow("invalid_frame");
      expect(() => parseResponse(reply)).toThrow("invalid_frame");
    }
    for (const value of [
      null,
      { ...occluder, pid: 0 },
      { ...occluder, app: "" },
      { ...occluder, bundleId: 123 },
      { ...occluder, layer: 0.5 },
      { ...occluder, window: 0x100000000 },
      { ...occluder, bounds: [0, 0, 100] },
      { ...occluder, bounds: [0, 0, 0, 100] },
      { ...occluder, title: "Private alert title" },
    ]) {
      expect(() =>
        parseResponse({ ...legacy, error: { ...legacy.error, occluder: value } }, "act"),
      ).toThrow("invalid_frame");
    }
    expect(() => parseResponse({ ...legacy, error: { code: "busy", occluder } }, "act")).toThrow(
      "invalid_frame",
    );
  });

  it("bounds IDs and action values by UTF-8 byte length", () => {
    const id = "🌱".repeat(16);
    expect(makeRequest(id, "windows", undefined)).toEqual({ v: 1, id, method: "windows" });
    expect(() => makeRequest(`${id}a`, "windows", undefined)).toThrow("invalid_request");
    expect(() => makeRequest("", "windows", undefined)).toThrow("invalid_request");
    expect(() => makeRequest("\ud800", "windows", undefined)).toThrow("invalid_request");
    expect(makeRequest("1", "observe", { binding }).params).toEqual({ binding });
    for (const action of ["click"] as const) {
      expect(
        makeRequest("1", "act", { binding, steps: [{ element: 1, type: action }] }).params?.steps[0]
          .type,
      ).toBe(action);
    }
    for (const value of ["", "🌱".repeat(4096), false, -1.25]) {
      expect(
        makeRequest("1", "act", { binding, steps: [{ element: 1, type: "set_value", value }] })
          .params,
      ).toMatchObject({ steps: [{ value }] });
    }
  });

  it("recognizes the stable failures and distinguishes unknown action outcomes", () => {
    for (const code of [
      "invalid_frame",
      "frame_limit",
      "invalid_request",
      "unsupported_version",
      "method_unavailable",
      "authentication_failed",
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
    ]) {
      const failure = { v: 1, id: "1", ok: false, error: { code } };
      expect(parseResponse(failure, "act")).toEqual(failure);
    }
    expect(
      parseResponse({ v: 1, id: null, ok: false, error: { code: "frame_limit" } }),
    ).toMatchObject({ id: null });
    expect(() => parseResponse({ v: 1, id: "1", ok: false, error: { code: "other" } })).toThrow(
      "invalid_frame",
    );
    expect(() => parseResponse({ v: 2, id: "1", ok: false, error: { code: "busy" } })).toThrow(
      "invalid_frame",
    );
    expect(() =>
      parseResponse({ v: 1, id: null, ok: true, result: results.windows }, "windows"),
    ).toThrow("invalid_frame");
    for (const code of ["consent_denied", "cancel_requested", "key_revoked"])
      expect(() => parseResponse({ v: 1, id: "1", ok: false, error: { code } })).toThrow(
        "invalid_frame",
      );
    expect(new ComputerUseError("busy").retryable).toBe(true);
    expect(new ComputerUseError("action_outcome_unknown")).toMatchObject({
      retryable: false,
      actionOutcomeUnknown: true,
    });
  });
});

it("serializes hello", () => {
  const frame = encodeFrame(makeRequest("1", "hello", params.hello));
  expect(JSON.parse(frame.subarray(8).toString())).toEqual({
    v: 1,
    id: "1",
    method: "hello",
    params: params.hello,
  });
  const reply = { v: 1, id: "1", ok: true, result: results.hello };
  expect(parseResponse(reply, "hello")).toEqual(reply);
});

it("serializes every input action and rejects invalid fields before dispatch", () => {
  const point = { x: 10, y: 20 };
  const inputs: Step[] = [
    { ...point, type: "click", button: "middle", clickCount: 3, modifiers: ["command"] },
    { ...point, type: "click" },
    { ...point, type: "drag", toX: 0, toY: 1, steps: 60 },
    { ...point, type: "scroll", direction: "left", pages: 2 },
    { type: "key_press", key: "shift+option+F12" },
    { type: "key_press", key: "👩‍💻" },
    { type: "type_text", text: "🌱".repeat(4096) },
    { type: "perform", element: 4, action: "AXShowMenu" },
    { type: "scroll", element: 4, direction: "down", pages: 10 },
    { type: "key_press", key: "cmd+s" },
    { type: "key_press", key: "shift+cmd+z" },
    { type: "key_press", key: "+" },
    { type: "key_press", key: "cmd++" },
    { type: "key_press", key: "shift+cmd++" },
  ];
  for (const input of inputs) {
    const frame = encodeFrame(makeRequest("1", "act", { binding, steps: [input] }));
    expect(JSON.parse(frame.subarray(8).toString()).params).toEqual({ binding, steps: [input] });
  }
  for (const invalid of [
    { ...inputs[0], clickCount: 4 },
    { ...inputs[0], button: "other" },
    { ...inputs[0], element: "r" },
    { ...inputs[1], x: Infinity },
    { ...inputs[2], steps: 0 },
    { ...inputs[2], toY: undefined },
    { ...inputs[3], pages: 0 },
    { ...inputs[3], pages: 11 },
    { ...inputs[4], key: "shift+shift+z" },
    { ...inputs[4], key: "alt+s" },
    { ...inputs[4], key: "f13" },
    { ...inputs[6], text: "" },
    { ...inputs[6], text: "🌱".repeat(4097) },
  ]) {
    expect(() => makeRequest("1", "act", { binding, steps: [invalid] } as ActParams)).toThrow(
      "invalid_request",
    );
  }
});

it("pins the same Rome Developer ID requirement as the native release gate", () => {
  const script = readFileSync(new URL("../../scripts/computer-use.swift", import.meta.url), "utf8");
  const native = script.match(/^let releaseSigningRequirement = #"(.*)"#$/m)?.[1];
  expect(RELEASE_SIGNING_REQUIREMENT).toBe(native);
  for (const pin of [
    'identifier "com.rome.computer-use"',
    "anchor apple generic",
    "certificate 1[field.1.2.840.113635.100.6.2.6]",
    "certificate leaf[field.1.2.840.113635.100.6.1.13]",
    'certificate leaf[subject.OU] = "4YWXB26F39"',
  ])
    expect(RELEASE_SIGNING_REQUIREMENT).toContain(pin);
  expect(script).toContain("let expression = release ? releaseSigningRequirement");
});

it("refuses actionId and the removed actions, and accepts click on an element", () => {
  for (const params of [
    { binding, action: "type_text", text: "a", actionId: instance },
    { binding, action: "press", element: "r" },
    { binding, action: "increment", element: "r" },
    { binding, action: "decrement", element: "r" },
    { binding, action: "move", x: 1, y: 2 },
    { binding, action: "click", element: "r", x: 1, y: 2 },
    { binding, action: "click", element: "r", button: "right" },
  ])
    expect(() => requestParams("act", params)).toThrow("invalid_request");
  const batch = { binding, steps: [{ type: "click", element: 1 }] };
  expect(requestParams("act", batch)).toEqual(batch);
  for (const steps of [
    [],
    Array(33).fill(batch.steps[0]),
    [...batch.steps, { type: "key_press", key: "cmd+" }],
  ])
    expect(() => requestParams("act", { binding, steps })).toThrow("invalid_request");
});

it("validates every step before accepting a batch and pairs observation fields", () => {
  const good = { type: "click", element: 2 };
  for (const bad of [
    { type: "set_value", element: 2 },
    { type: "set_value", element: 2, value: "🌱".repeat(4097) },
    { type: "set_value", element: 2, value: Infinity },
    { type: "perform", element: 2, action: "" },
    { type: "click", element: 2, button: "right" },
    { type: "scroll", element: 1, x: 0, y: 1, direction: "up", pages: 1 },
    { type: "press", element: 2 },
    { type: "key_press", key: "ctrl+control+s" },
    { type: "key_press", key: "cmd++s" },
    { type: "key_press", key: "cmd+++" },
    { type: "key_press", key: "++" },
  ])
    expect(() => requestParams("act", { binding, steps: [good, bad] })).toThrow("invalid_request");
  for (const tree of [
    "0 AXWindow",
    "1 AXWindow\n  1 AXButton",
    "AXWindow",
    "1 AXWindow\ninjected",
  ]) {
    expect(() =>
      parseResponse(
        { v: 1, id: "1", ok: true, result: { binding, tree, truncated: false } },
        "observe",
      ),
    ).toThrow("invalid_frame");
  }
  for (const observe of [false, { element: "1" }, { screenshot: 1 }, { bad: true }])
    expect(() => requestParams("act", { binding, steps: [good], observe })).toThrow(
      "invalid_request",
    );
});

it("reads covering windows whose refs continue the observed tree's numbering", () => {
  const tree = "window\n1 AXWindow {}\nmenuBar\n2 AXMenuBar {}\npopups\n3 AXSheet {}";
  const alert = {
    app: "UserNotificationCenter",
    bundleId: "com.apple.UserNotificationCenter",
    title: "",
    bounds: [200, 150, 260, 120],
    kind: "system",
    tree: '4 AXWindow {"actions":[]}\n  5 AXButton {"actions":["AXPress"],"title":"OK"}',
  };
  const other = { ...alert, app: "Mail", bundleId: "com.apple.mail", kind: "app", tree: "" };
  const result = { binding, tree, covering: [alert, other], truncated: false };
  const message = { v: 1, id: "1", ok: true, result };
  expect(parseResponse(message, "observe")).toEqual(message);
  const acted = {
    v: 1,
    id: "1",
    ok: true,
    result: { ...result, dispatched: true, completedSteps: 1, settled: true },
  };
  expect(parseResponse(acted, "act")).toEqual(acted);
  for (const covering of [
    [{ ...alert, kind: "dialog" }],
    [{ ...alert, tree: "3 AXWindow {}" }],
    [alert, { ...other, tree: "5 AXWindow {}" }],
    [{ ...alert, tree: "window\n4 AXWindow {}" }],
    [{ ...alert, bounds: [0, 0, 0, 10] }],
    [{ ...alert, pid: 12 }],
    {},
  ])
    expect(() => parseResponse({ ...message, result: { ...result, covering } }, "observe")).toThrow(
      "invalid_frame",
    );
  expect(() =>
    parseResponse(
      {
        v: 1,
        id: "1",
        ok: true,
        result: { binding, dispatched: true, completedSteps: 1, covering: [] },
      },
      "act",
    ),
  ).toThrow("invalid_frame");
});

it("reads focused window metadata and a shared integer index space across the window, menu and popups", () => {
  const tree = "window\n1 AXWindow {}\nmenuBar\n2 AXMenuBar {}\npopups\n3 AXSheet {}";
  const message = { v: 1, id: "1", ok: true, result: { binding, tree, truncated: false } };
  expect(parseResponse(message, "observe")).toEqual(message);
  const list = { v: 1, id: "1", ok: true, result: { windows: [{ ...window, focused: true }] } };
  expect(parseResponse(list, "windows")).toEqual(list);
  expect(() =>
    parseResponse({ ...list, result: { windows: [{ ...window, focused: "yes" }] } }, "windows"),
  ).toThrow("invalid_frame");
  expect(() =>
    parseResponse(
      { ...message, result: { ...message.result, tree: tree.replace("3 AXSheet", "2 AXSheet") } },
      "observe",
    ),
  ).toThrow("invalid_frame");
});
