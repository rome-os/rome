export type RuntimePhase =
  | "starting_rome"
  | "waiting_for_health"
  | "ready"
  | "waiting_for_user"
  | "failed";

export type RuntimePrimaryAction =
  | "retry"
  | "open_dashboard"
  | "sign_in"
  | "choose_instance"
  | "open_cloud"
  | "none";

/** Which screen the sign-in guide shows. Older main processes leave it out. */
export type RuntimeView =
  | "connecting"
  | "sign_in"
  | "sign_in_ended"
  | "no_rome"
  | "choose"
  | "provisioning"
  | "starting"
  | "stopped"
  | "unreachable"
  | "failed"
  | "ready";

export interface RuntimeStatus {
  phase: RuntimePhase;
  title: string;
  detail: string;
  primaryAction: RuntimePrimaryAction;
  dashboardUrl: string;
  lastError: string | null;
  macSetup?: true;
  view?: RuntimeView;
  instanceName?: string;
}

export type UpdaterState =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error";

export interface UpdaterProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface UpdateStatus {
  state: UpdaterState;
  autoUpdateEnabled: boolean;
  currentVersion: string;
  updateVersion: string | null;
  lastCheckedAt: string | null;
  message: string;
  error: string | null;
  progress: UpdaterProgress | null;
}

/**
 * Which Rome the app opens. No instance is Rome Cloud sign-in before one is
 * picked, which is where a new install starts.
 */
export interface RuntimeTarget {
  kind: "remote";
  instance: { id: string; name: string; origin: string } | null;
}

/** Whether this computer is reachable as a device of the signed-in account. */
export type DeviceStatus =
  | { state: "off" }
  | {
      state: "disabled" | "connecting" | "connected" | "offline";
      deviceId: string;
      name: string;
      connection?: "connecting" | "connected" | "offline";
      computerUse?: boolean;
    };

export interface CloudState {
  signedIn: boolean;
  cloudOrigin: string;
  /** The Rome this launch opened. */
  activeTarget: RuntimeTarget;
  /** The Rome the next launch opens. */
  savedTarget: RuntimeTarget;
  /** The folder an earlier build's private VM left on this computer, or null. */
  legacyRuntimeDir: string | null;
  device: DeviceStatus;
}

export interface CloudInstance {
  id: string;
  name: string;
  slug: string;
  origin: string;
  status: string;
}

export type InstanceEnrollResult =
  | { ok: true; instanceId: string; account: { id: string; email: string } | null }
  | { ok: false; error: string };

export type DesktopLocale = "en" | "zh-Hans" | "zh-Hant" | "ja";

export type MacSetupAction = "skip" | "open";
export type MacPermissionId = "notifications" | "microphone" | "shareSelection" | "computerUse";
export type MacPermissionState = "on" | "off" | "denied" | "waiting" | "unknown";
export type MacPermissions = Record<MacPermissionId, MacPermissionState> & {
  notificationsPreference: boolean;
  notificationsRequested: boolean;
  computerUseDeviceEnabled: boolean;
  computerUseAvailable?: boolean;
};

export const NOTIFICATIONS_ENABLED_KEY = "notifications.enabled";

export interface RomeApi {
  locale: {
    get(): Promise<DesktopLocale>;
    set(locale: DesktopLocale | null): Promise<void>;
  };
  device: {
    get(): Promise<DeviceStatus>;
    setEnabled(enabled: boolean): Promise<DeviceStatus>;
  };
  onboarding: {
    completeMacSetup(action: MacSetupAction): Promise<void>;
  };
  macPermissions?: {
    getAll(): Promise<MacPermissions>;
    request(id: MacPermissionId): Promise<void>;
    openSystemSettings(id: MacPermissionId): Promise<void>;
  };
  settings: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    openWindow(): Promise<void>;
  };
  instance: {
    enroll(): Promise<InstanceEnrollResult>;
  };
  cloud: {
    getState(): Promise<CloudState>;
    signIn(): Promise<CloudState>;
    cancelSignIn(): Promise<void>;
    signOut(): Promise<CloudState>;
    listInstances(): Promise<CloudInstance[]>;
  };
  runtime: {
    getStatus(): Promise<RuntimeStatus>;
    /** Applies in place on the welcome screen, otherwise relaunches. */
    setTarget(target: RuntimeTarget): Promise<"switched" | "relaunching">;
    chooseInstance(instanceId: string): Promise<RuntimeStatus>;
    ensureReady(): Promise<RuntimeStatus>;
    /** Opens the Rome Cloud dashboard in the browser. */
    openCloud(): Promise<void>;
    openLogs(): Promise<void>;
  };
  updater: {
    getStatus(): Promise<UpdateStatus>;
    check(): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    install(): Promise<UpdateStatus>;
    setAutoUpdateEnabled(enabled: boolean): Promise<UpdateStatus>;
  };
  pill: {
    setSize(width: number, height: number): void;
    click(): void;
    dragStart(grabX: number, grabY: number): void;
    dragMove(): void;
    dragEnd(): void;
    contextMenu(): void;
  };
  on(channel: "locale:changed", callback: (locale: DesktopLocale) => void): () => void;
  on(
    channel: "macPermissions:changed",
    callback: (permissions: MacPermissions) => void,
  ): () => void;
  on(channel: "runtime:status", callback: (status: RuntimeStatus) => void): () => void;
  on(channel: "updater:status", callback: (status: UpdateStatus) => void): () => void;
  on(channel: "device:status", callback: (status: DeviceStatus) => void): () => void;
  on(channel: string, callback: (...args: unknown[]) => void): () => void;
}

declare global {
  interface Window {
    rome: RomeApi;
  }
}

function createMockRomeApi(): RomeApi {
  const params = new URLSearchParams(window.location.search);
  const setup = params.get("macSetup");
  const requestedLocale = params.get("locale");
  const locale =
    requestedLocale === "zh-Hans" || requestedLocale === "zh-Hant" || requestedLocale === "ja"
      ? requestedLocale
      : "en";
  const MOCK_RUNTIME_STATUS: RuntimeStatus = setup
    ? {
        phase: "ready",
        title: "Rome is ready",
        detail: "",
        primaryAction: "none",
        dashboardUrl: "https://romeos.cc",
        lastError: null,
        macSetup: true,
        view: "ready",
        instanceName: "Ray's Rome",
      }
    : {
        phase: "waiting_for_user",
        title: "Welcome to Rome",
        detail: "Sign in with your Rome Cloud account to open your Rome.",
        primaryAction: "sign_in",
        dashboardUrl: "https://romeos.cc",
        lastError: null,
        view: "sign_in",
      };

  const MOCK_UPDATE_STATUS: UpdateStatus = {
    state: "not-available",
    autoUpdateEnabled: true,
    currentVersion: "0.1.7",
    updateVersion: "0.1.7",
    lastCheckedAt: new Date().toISOString(),
    message: "Rome is up to date.",
    error: null,
    progress: null,
  };

  const MOCK_CLOUD_STATE: CloudState = {
    signedIn: false,
    cloudOrigin: "https://romeos.cc",
    activeTarget: { kind: "remote", instance: null },
    savedTarget: { kind: "remote", instance: null },
    legacyRuntimeDir: "/Users/dev/.rome-desktop/runtime",
    device: { state: "off" },
  };

  const mockDeviceOn: DeviceStatus = {
    state: "connected",
    deviceId: "device-mock",
    name: "Ray's MacBook Pro",
    connection: "connected",
    computerUse: true,
  };
  let mockDevice: DeviceStatus = mockDeviceOn;

  const log = (name: string, ...args: unknown[]) =>
    console.info(`[rome-api mock] ${name}`, ...args);

  let permissions: MacPermissions = {
    notifications: "unknown",
    notificationsPreference: true,
    notificationsRequested: false,
    microphone: "off",
    shareSelection: "off",
    computerUse: setup === "waiting" ? "waiting" : "off",
    computerUseDeviceEnabled: true,
  };
  const permissionListeners = new Set<(permissions: MacPermissions) => void>();
  const publishPermissions = () => {
    for (const listener of permissionListeners) listener(permissions);
  };

  return {
    locale: {
      get: async () => locale,
      set: async (next) => log("locale.set", next),
    },
    device: {
      get: async () => mockDevice,
      setEnabled: async (enabled) => {
        log("device.setEnabled", enabled);
        mockDevice = enabled
          ? { ...mockDeviceOn }
          : { ...mockDeviceOn, state: "disabled", computerUse: false };
        return mockDevice;
      },
    },
    onboarding: {
      completeMacSetup: async (action) => {
        log("onboarding.completeMacSetup", action);
        window.location.href = window.location.pathname;
      },
    },
    macPermissions: {
      getAll: async () => permissions,
      request: async (id) => {
        if (id === "notifications") {
          permissions = {
            ...permissions,
            notificationsPreference: true,
            notificationsRequested: true,
          };
        } else {
          permissions = { ...permissions, [id]: id === "microphone" ? "on" : "waiting" };
        }
        publishPermissions();
      },
      openSystemSettings: async (id) => log("macPermissions.openSystemSettings", id),
    },
    settings: {
      get: async (key) => {
        log("settings.get", key);
        return null;
      },
      set: async (key, value) => {
        log("settings.set", key, value);
        if (key === NOTIFICATIONS_ENABLED_KEY) {
          permissions = { ...permissions, notificationsPreference: value !== "false" };
        }
      },
      openWindow: async () => {
        log("settings.openWindow");
      },
    },
    instance: {
      enroll: async () => {
        log("instance.enroll");
        return {
          ok: true,
          instanceId: "inst-mock",
          account: { id: "acct-mock", email: "dev@example.com" },
        };
      },
    },
    cloud: {
      getState: async () => MOCK_CLOUD_STATE,
      signIn: async () => {
        log("cloud.signIn");
        return { ...MOCK_CLOUD_STATE, signedIn: true };
      },
      cancelSignIn: async () => {
        log("cloud.cancelSignIn");
      },
      signOut: async () => {
        log("cloud.signOut");
        return { ...MOCK_CLOUD_STATE, signedIn: false };
      },
      listInstances: async () => [
        {
          id: "instance-mock",
          name: "ray",
          slug: "ray",
          origin: "https://ray.romeos.cc",
          status: "running",
        },
      ],
    },
    runtime: {
      getStatus: async () => MOCK_RUNTIME_STATUS,
      setTarget: async (target) => {
        log("runtime.setTarget", target);
        return "relaunching";
      },
      chooseInstance: async (instanceId) => {
        log("runtime.chooseInstance", instanceId);
        return MOCK_RUNTIME_STATUS;
      },
      ensureReady: async () => {
        log("runtime.ensureReady");
        return MOCK_RUNTIME_STATUS;
      },
      openCloud: async () => {
        log("runtime.openCloud");
      },
      openLogs: async () => {
        log("runtime.openLogs");
      },
    },
    updater: {
      getStatus: async () => MOCK_UPDATE_STATUS,
      check: async () => {
        log("updater.check");
        return MOCK_UPDATE_STATUS;
      },
      download: async () => {
        log("updater.download");
        return MOCK_UPDATE_STATUS;
      },
      install: async () => {
        log("updater.install");
        return MOCK_UPDATE_STATUS;
      },
      setAutoUpdateEnabled: async (enabled) => {
        log("updater.setAutoUpdateEnabled", enabled);
        return { ...MOCK_UPDATE_STATUS, autoUpdateEnabled: enabled };
      },
    },
    pill: {
      setSize: (width, height) => log("pill.setSize", width, height),
      click: () => log("pill.click"),
      dragStart: (grabX, grabY) => log("pill.dragStart", grabX, grabY),
      dragMove: () => {},
      dragEnd: () => log("pill.dragEnd"),
      contextMenu: () => log("pill.contextMenu"),
    },
    on: (channel, callback) => {
      if (channel !== "macPermissions:changed") return () => {};
      const listener = callback as (value: MacPermissions) => void;
      permissionListeners.add(listener);
      return () => permissionListeners.delete(listener);
    },
  };
}

function resolveRomeApi(): RomeApi {
  if (window.rome) return window.rome;
  if (process.env.NODE_ENV === "development") {
    console.warn("[rome-api] window.rome missing, falling back to dev mock.");
    return createMockRomeApi();
  }
  throw new Error("window.rome bridge is unavailable — preload script did not run.");
}

export const romeApi: RomeApi = resolveRomeApi();

/**
 * The message a person should read. Errors from main arrive wrapped as
 * "Error invoking remote method 'x': NativeAuthError: …"; only the last part
 * means anything to them.
 */
export function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message
    .replace(/^Error invoking remote method '[^']*': /, "")
    .replace(/^(?:[A-Za-z]*Error): /, "");
}
