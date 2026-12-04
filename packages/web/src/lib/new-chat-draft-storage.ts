import { DEFAULT_PROJECT_NAME } from "@/lib/chat-constants";
import type { SkillSelection } from "@/components/chat/composer/SkillCommandChip";
import {
  clearChatDraft,
  currentAuthEpoch,
  invalidateChatDrafts,
  loadChatDraft,
  NEW_CHAT_DRAFT,
  saveChatDraft,
} from "./chat-draft-storage";
import type { AgentMention, PendingUpload } from "./chat-types";
import type { DraftDeviceFolder } from "./device-folder";

export { currentAuthEpoch };

/** The New chat page's draft: the chat draft kept under `NEW_CHAT_DRAFT`, with its picks. */
export interface NewChatDraft {
  version: 1;
  text: string;
  projectPath: string;
  agentMention: AgentMention | null;
  skill: SkillSelection | null;
  deviceFolder?: DraftDeviceFolder | null;
  uploads?: PendingUpload[];
}

export function loadNewChatDraft(): NewChatDraft | null {
  const draft = loadChatDraft(NEW_CHAT_DRAFT);
  if (!draft) return null;
  return {
    version: 1,
    text: draft.text,
    projectPath: draft.context?.projectPath ?? DEFAULT_PROJECT_NAME,
    agentMention: draft.context?.agentMention ?? null,
    skill: draft.skill,
    ...(draft.context?.deviceFolder ? { deviceFolder: draft.context.deviceFolder } : {}),
    ...(draft.uploads.length ? { uploads: draft.uploads } : {}),
  };
}

export function saveNewChatDraft(draft: NewChatDraft, authEpoch = currentAuthEpoch()) {
  const picked =
    draft.projectPath !== DEFAULT_PROJECT_NAME || draft.agentMention || draft.deviceFolder;
  saveChatDraft(
    NEW_CHAT_DRAFT,
    {
      text: draft.text,
      skill: draft.skill,
      context: picked
        ? {
            projectPath: draft.projectPath,
            agentMention: draft.agentMention,
            deviceFolder: draft.deviceFolder ?? null,
          }
        : null,
      ...(draft.uploads ? { uploads: draft.uploads } : {}),
    },
    authEpoch,
  );
}

export function clearNewChatDraft() {
  clearChatDraft(NEW_CHAT_DRAFT);
}

/** Invalidates drafts in every tab when they next load, without sharing their content. */
export function invalidateNewChatDrafts() {
  clearNewChatDraft();
  invalidateChatDrafts();
}
