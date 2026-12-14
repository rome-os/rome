export {
  connectHost,
  defaultDeviceName,
  type HostCredential,
  type HostEvent,
  type HostOptions,
} from "./connect.js";
export { connectLimitedHost, type LimitedHostOptions } from "./limited-host.js";
export { loginDevice, type DeviceSession } from "./login.js";
export { type GatewayBadge, type GatewayNotification } from "./protocol.js";
export { loginDeviceCode, type DeviceAuthorizationPrompt } from "./device-authorization.js";
export { createFileCredentialStore, type CredentialStore } from "./storage.js";
export {
  createHelperPermissionCache,
  helperAvailable,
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
