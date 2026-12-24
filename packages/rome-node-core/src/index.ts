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

export { computerRefusal } from "./computer-use/refusal.js";
export { COMPUTER_USE_GUIDE, COMPUTER_USE_USAGE } from "./computer-use/guide.js";
export {
  abilitiesOf,
  lacksTools,
  COMPUTER_ABILITIES,
  type ComputerAbility,
  type ComputerBytes,
  type ComputerTool,
  type DescribedAbility,
} from "./computer-abilities.js";
