export {
  connectHost,
  defaultDeviceName,
  type HostCredential,
  type HostEvent,
  type HostOptions,
} from "./connect.js";
export { connectLimitedHost, type LimitedHostOptions } from "./limited-host.js";
export type { EnsureComputerUseHelper } from "./computer-use/host.js";
export {
  isComputerUseOptedIn,
  migrateComputerUseOptIn,
  optInStatePath,
  readComputerUseOptIn,
  setComputerUseOptIn,
  type ComputerUseOptInSource,
  type ComputerUseOptInState,
} from "./computer-use/opt-in.js";
export { loginDevice, type DeviceSession } from "./login.js";
export { type GatewayNotification } from "./protocol.js";
export { loginDeviceCode, type DeviceAuthorizationPrompt } from "./device-authorization.js";
export { createFileCredentialStore, type CredentialStore } from "./storage.js";
export {
  discoverHelper,
  findInstalledHelper,
  hasStagedHelperDirectory,
  stagedHelperPath,
} from "./computer-use/discovery.js";
export {
  APP_NAME,
  RELEASE_SIGNING_REQUIREMENT,
  createHelperPermissionCache,
  launchPermissionSetup,
  probeHelperPermissions,
  type HelperPermissionCache,
  type PermissionSetupOptions,
  type PermissionSetupPane,
} from "./computer-use/launch.js";
export {
  AuditStore,
  type AuditContentPreview,
  type AuditItem,
  type AuditQuery,
  type AuditResult,
  type AuditStats,
  type AuditStatus,
  type AuditSummary,
  type ContentName,
} from "./audit.js";

export {
  stageComputerUseHelper,
  type PublishBundle,
  type StagingOptions,
} from "./computer-use/staging.js";
