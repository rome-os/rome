import { describe, expect, it } from "@rstest/core";
import { readFileSync } from "node:fs";
import { encodeFrame } from "./frames.js";
import {
  type Step,
  type ActParams,
  ComputerUseError,
  makeRequest,
  type Method,
  parseResponse,
  type RequestParams,
  requestParams,
  sessionParams,
  type Results,
} from "./protocol.js";

const binding = "0f8fad5b-d9cb-469f-a165-70867728950e";
const instance = "7C9E6679-7425-40DE-944B-E07FC1F90AE7";
const mac = Buffer.alloc(32, 0xff).toString("base64");
const window: Results["get"]["window"] = {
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
    coverCode: true,
    capturePromptCode: true,
    sessionApi: 8,
  },
  access_status: { afterRevision: 1 },
  recheck_access: undefined,
  windows: { application: "Notes" },
  bind: { bundleId: window.bundleId, windows: [7] },
  readWindows: { binding, windows: [7], requireAll: true },
  unbind: { binding },
  get: { binding, window: 7, element: 1, screenshot: false },
  act: { binding, window: 7, steps: [{ type: "click", element: 1 }] },
};

const state = {
  binding,
  window,
  windows: [{ window: 7, title: "" }],
  tree: "1 AXWindow {}",
  truncated: false,
};
const results = {
  hello: { instance, helperPid: 123, locale: "ja", sessionApi: 8 },
  access_status: { revision: 2, status: "authorized" },
  recheck_access: {
    revision: 1,
    status: "needs_system_permission",
    missing: ["screen_recording"],
  },
  windows: { windows: [window] },
  bind: {
    binding,
    bundleId: window.bundleId,
    windows: [{ window: 7, title: "", tree: state.tree, truncated: false }],
  },
  readWindows: { binding, windows: [{ window: 7, title: "", tree: state.tree, truncated: false }] },
  unbind: { binding, released: true },
  get: {
    ...state,
    tree: '1 AXButton {"value":"long text","valueTruncated":true}',
    truncated: true,
  },
  act: { ...state, settled: true, dispatched: true, completedSteps: 1 },
};

const invalidParams = {
  hello: [
    { nonce: mac, proof: mac },
    { source: "Unverified" },
    { locale: 123 },
    { includeAccess: "true" },
    { promptCode: "true" },
    { coverCode: "true" },
    { capturePromptCode: "true" },
    { paused: 1 },
    { consentMode: "session_only" },
    { scope: { scopeId: "chat" } },
    { build: 4 },
  ],
  access_status: [{}, { afterRevision: 0 }],
  recheck_access: [{}, null],
  windows: [{ application: 1 }, { other: "Notes" }],
  bind: [
    { window: 7 },
    { bundleId: "" },
    { bundleId: "a b" },
    ...[[0], [2 ** 32], [1.5], [7, 7]].map((windows) => ({ bundleId: window.bundleId, windows })),
  ],
  readWindows: [
    { binding },
    { binding, windows: [] },
    { binding, windows: [1, 1], requireAll: true },
  ],
  unbind: [{ binding: "wrong" }],
  get: [
    { binding },
    { window: 7, binding: "root" },
    { window: 7, binding, screenshot: 1 },
    { window: 7, binding, element: "" },
  ],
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
    { ...results.hello, build: 4 },
    { ...results.hello, auth: "session" },
    { ...results.hello, locale: "ja-JP" },
    { ...results.hello, pid: 123, proof: mac },
    { ...results.hello, status: "challenge_required", challenge: mac },
  ],
  access_status: [
    { revision: 0, status: "authorized" },
    { ...results.recheck_access, missing: [] },
  ],
  recheck_access: [
    { ...results.recheck_access, missing: ["unknown"] },
    { ...results.recheck_access, guideOpened: true },
  ],
  windows: [
    { windows: [{ ...window, bounds: [0, 1, -2, 3] }] },
    { windows: [{ ...window, bundleId: 5 }] },
  ],
  bind: [
    { binding, window },
    { ...results.bind, binding: "not-uuid" },
    { ...results.bind, windows: [{ window: 7, title: "", tree: 1 }] },
    { ...results.bind, windows: [{ window: 7, title: "", readError: "other" }] },
    {
      ...results.bind,
      windows: [{ window: 7, title: "", tree, truncated: false, readError: "capture_failed" }],
    },
  ],
  readWindows: [
    { binding },
    { binding, windows: [window] },
    { binding, windows: [], screenshot: true },
  ],
  unbind: [{ binding, released: false }],
  get: [
    { binding, tree: state.tree, truncated: false },
    { ...results.get, truncated: 0 },
    { ...results.get, tree: { ...tree, children: [{ ...tree, actions: ["press"] }] } },
    { ...results.get, tree: { ...tree, actions: ["increment"] } },
    { ...results.get, tree: { ...tree, value: {} } },
    { ...results.get, tree: { ...tree, valueTruncated: true } },
    { ...results.get, tree: { ...tree, value: "abc", valueTruncated: false } },
    { ...results.get, screenshot: { mimeType: "image/jpeg", width: 1, height: 1, bytes: 33 } },
    // The longest edge stays within a model's inline image limit.
    {
      ...results.get,
      screenshot: { mimeType: "image/png", width: 1569, height: 1, bytes: 33 },
    },
  ],
  act: [
    { binding, dispatched: true, completedSteps: 1 },
    { ...results.act, settled: undefined },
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

  it("accepts the covering window on screen_covered for any method", () => {
    const occluder = {
      pid: 505,
      bundleId: "com.baidu.inputmethod.BaiduIM",
      app: "百度输入法",
      layer: 2147483631,
      window: 4754,
      bounds: [0, 0, 1920, 1080],
    };
    for (const method of ["hello", "windows", "bind", "act"] as const) {
      const reply = { v: 1, id: "1", ok: false, error: { code: "screen_covered", occluder } };
      expect(parseResponse(reply, method)).toEqual(reply);
      const bare = { v: 1, id: "1", ok: false, error: { code: "screen_covered" } };
      expect(parseResponse(bare, method)).toEqual(bare);
    }
    expect(() =>
      parseResponse({ v: 1, id: "1", ok: false, error: { code: "console_unavailable", occluder } }),
    ).toThrow("invalid_frame");
    expect(() =>
      parseResponse({
        v: 1,
        id: "1",
        ok: false,
        error: { code: "screen_covered", occluder: { ...occluder, title: "Private" } },
      }),
    ).toThrow("invalid_frame");
  });

  it("bounds IDs and action values by UTF-8 byte length", () => {
    const id = "🌱".repeat(16);
    expect(makeRequest(id, "windows", undefined)).toEqual({ v: 1, id, method: "windows" });
    expect(() => makeRequest(`${id}a`, "windows", undefined)).toThrow("invalid_request");
    expect(() => makeRequest("", "windows", undefined)).toThrow("invalid_request");
    expect(() => makeRequest("\ud800", "windows", undefined)).toThrow("invalid_request");
    expect(makeRequest("1", "get", { binding, window: 7 }).params).toEqual({ binding, window: 7 });
    for (const action of ["click"] as const) {
      expect(
        makeRequest("1", "act", { binding, window: 7, steps: [{ element: 1, type: action }] })
          .params?.steps[0].type,
      ).toBe(action);
    }
    for (const value of ["", "🌱".repeat(4096), false, -1.25]) {
      expect(
        makeRequest("1", "act", {
          binding,
          window: 7,
          steps: [{ element: 1, type: "set_value", value }],
        }).params,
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
      "screen_capture_prompt_active",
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
    const frame = encodeFrame(makeRequest("1", "act", { binding, window: 7, steps: [input] }));
    expect(JSON.parse(frame.subarray(8).toString()).params).toEqual({
      binding,
      window: 7,
      steps: [input],
    });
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
    expect(() =>
      makeRequest("1", "act", { binding, window: 7, steps: [invalid] } as ActParams),
    ).toThrow("invalid_request");
  }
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
  const batch = { binding, window: 7, steps: [{ type: "click", element: 1 }] };
  expect(requestParams("act", batch)).toEqual(batch);
  for (const steps of [
    [],
    Array(33).fill(batch.steps[0]),
    [...batch.steps, { type: "key_press", key: "cmd+" }],
  ])
    expect(() => requestParams("act", { binding, window: 7, steps })).toThrow("invalid_request");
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
    expect(() => requestParams("act", { binding, window: 7, steps: [good, bad] })).toThrow(
      "invalid_request",
    );
  for (const tree of [
    "0 AXWindow",
    "1 AXWindow\n  1 AXButton",
    "AXWindow",
    "1 AXWindow\ninjected",
  ]) {
    expect(() =>
      parseResponse({ v: 1, id: "1", ok: true, result: { ...state, tree } }, "get"),
    ).toThrow("invalid_frame");
  }
  for (const observe of [false, { element: "1" }, { screenshot: 1 }, { bad: true }])
    expect(() => requestParams("act", { binding, window: 7, steps: [good], observe })).toThrow(
      "invalid_request",
    );
});

it("reads focused window metadata and a shared integer index space across the window, menu and popups", () => {
  const tree = "window\n1 AXWindow {}\nmenuBar\n2 AXMenuBar {}\npopups\n3 AXSheet {}";
  const message = { v: 1, id: "1", ok: true, result: { ...state, tree } };
  expect(parseResponse(message, "get")).toEqual(message);
  const list = { v: 1, id: "1", ok: true, result: { windows: [{ ...window, focused: true }] } };
  expect(parseResponse(list, "windows")).toEqual(list);
  expect(() =>
    parseResponse({ ...list, result: { windows: [{ ...window, focused: "yes" }] } }, "windows"),
  ).toThrow("invalid_frame");
  expect(() =>
    parseResponse(
      { ...message, result: { ...message.result, tree: tree.replace("3 AXSheet", "2 AXSheet") } },
      "get",
    ),
  ).toThrow("invalid_frame");
});

it("keeps the action target separate from the subtree to read after a batch", () => {
  const target = { session: "s1", windowId: 7 };
  const steps = [{ type: "click", element: 3 }];
  const single = sessionParams("act", { ...target, action: "click", element: 3 });
  expect(single).toEqual({ session: "s1", window: 7, steps });
  expect(sessionParams("act", { ...target, steps, element: 5 })).toEqual({ ...single, element: 5 });
});

it("maps a single action to one native step and rejects mixed addressing", () => {
  const target = { session: "s1", windowId: 7, action: "perform", name: "AXShowMenu", element: 2 };
  expect(sessionParams("act", target)).toEqual({
    session: "s1",
    window: 7,
    steps: [{ type: "perform", action: "AXShowMenu", element: 2 }],
  });
  for (const args of [
    { ...target, steps: [] },
    { ...target, type: "click" },
    { ...target, window: 7 },
    { ...target, binding },
    { windowId: 7, action: "click", element: 1 },
    { session: "s1", windowId: 7, action: "click", element: 1, steps: [] },
    { session: "s1", window: 7, steps: [{ type: "click", element: 1 }] },
  ]) {
    expect(() => sessionParams("act", args)).toThrow("invalid_request");
  }
});
