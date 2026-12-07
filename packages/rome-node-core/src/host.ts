export {
  connectHost,
  defaultDeviceName,
  type HostCredential,
  type HostEvent,
  type HostOptions,
} from "./connect.js";
export { connectLimitedHost, type LimitedHostOptions } from "./limited-host.js";
export { loginDevice, type DeviceSession } from "./login.js";
export { type GatewayNotification } from "./protocol.js";
export { loginDeviceCode, type DeviceAuthorizationPrompt } from "./device-authorization.js";
export { createFileCredentialStore, type CredentialStore } from "./storage.js";
export type { ComputerUseHostOptions } from "./computer-use/host.js";
export {
  HelperConnection,
  type ConnectOptions,
  type ObserveResult,
} from "./computer-use/helper-client.js";
export {
  createHelperSetup,
  type HelperSetup,
  type HelperSetupOptions,
} from "./computer-use/setup.js";
export {
  packagedHelperPath,
  stageHelper,
  type PublishBundle,
  type StagedHelper,
  type StagingOptions,
} from "./computer-use/staging.js";
export {
  APP_NAME,
  HELPER_REQUIREMENT,
  helperSocketPath,
  stagedHelperPath,
} from "./computer-use/paths.js";
export {
  ComputerUseError,
  type Caller,
  type CallerKind,
  type HelperState,
} from "./computer-use/protocol.js";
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
