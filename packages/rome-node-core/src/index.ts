export {
  connectGateway,
  type GatewayClientOptions,
  type ConnectionStatus,
  type ClientSocket,
} from "./client.js";
export {
  MAX_MESSAGE_BYTES,
  byteLength,
  validId,
  type GatewayMessage,
  type InboundEnvelope,
  type OutboundEnvelope,
} from "./protocol.js";
export { CloudError, cloudOrigin, cloudRequest, gatewayConfig } from "./cloud.js";
export {
  actionError,
  isRecord,
  parseResponse,
  type ActionResponse,
  type ActionRequest,
  type BinaryActionResult,
} from "./actions.js";
export {
  FRAME_TYPE,
  FRAME_VERSION,
  MAX_FRAME_BYTES,
  frameFits,
  decodeMeta,
  encodeFrame,
  encodeMeta,
  isUuid,
  parseFrame,
  uuidBytes,
  uuidString,
  type Frame,
  type FrameType,
} from "./frame.js";
export {
  authorizationPayload,
  type AuthorizationChallenge,
  type VerifiedOrigin,
} from "./computer-use/protocol.js";
export {
  COMPUTER_USE_PROTOCOL,
  computerUseActions,
  leaseActions,
  leaseEndReasons,
  refusalOrder,
  isCapability,
  isComputerUseAction,
  isLease,
  isLeaseEndReason,
  isRefusal,
  isStopMark,
  speaksProtocol,
  stopMarkOf,
  type CapabilityState,
  type ComputerUseAction,
  type ComputerUseCapability,
  type Lease,
  type LeaseEndReason,
  type Refusal,
} from "./computer-use/contract.js";
