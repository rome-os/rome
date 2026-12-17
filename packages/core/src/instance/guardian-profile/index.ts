// The guardian's profile: their name and background, and the name they give
// their agent. Vocabulary: docs/design/access.md.

export {
  agentNameSchema,
  repairGuardianName,
  applyAgentName,
  applyGuardianName,
  applyGuardianProfile,
  applySetupDefaults,
  defaultGuardianName,
  writeGuardianBackground,
} from "./application/guardian-profile.js";
