import { canonicalModelSelection, openCodeCandidate } from "@rome/api-types/models";
import { useVoiceCallSelect } from "@/lib/voice-conversation/call";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ArrowUp, Lock, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ProjectSelector } from "@/components/project-selector";
import { cn } from "@/lib/utils";
import { ChatApiError, saveSetting } from "@/lib/chat-api";
import { useProjectCreator } from "@/hooks/use-project-creator";
import { useInvalidateSettings, useSettings } from "@/hooks/use-settings";
import { useAutoModelName, useDefaultProvider } from "@/hooks/use-default-provider";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import {
  DEFAULT_LARGE_MODEL_SELECTION,
  DEFAULT_PROJECT_NAME,
  DEFAULT_REASONING_EFFORT,
  LARGE_MODEL_OPTIONS,
} from "@/lib/chat-constants";
import { modelOptionLabel } from "@/lib/model-options";
import type { TFunction } from "i18next";
import { getProjectDisplayName, isReasoningEffort } from "@/lib/chat-helpers";
import type {
  AgentMention,
  PendingUpload,
  ReasoningEffort,
  ChatErrorNotice,
} from "@/lib/chat-types";
import {
  clampTextareaHeight,
  ComposerStreamError,
  handleFieldKeyDown,
  pasteFiles,
  TEXTAREA_MAX_HEIGHT,
} from "./composer/composer-field";
import { AgentMentionChip } from "./composer/AgentMentionChip";
import { ComposerAddMenu } from "./composer/ComposerAddMenu";
import { useChatDraft, useSaveDraftField } from "./composer/use-chat-draft";
import { AgentMentionMenu } from "./composer/AgentMentionMenu";
import { ModelSelectorMenu } from "./composer/ModelSelectorMenu";
import { TaskRunsAt } from "./composer/TaskRunsAt";
import {
  PromptSuggestion,
  PromptSuggestionButton,
  SUGGESTED_PLACEHOLDER,
  usePromptSuggestion,
} from "./composer/prompt-suggestion";
import { PendingUploadsList } from "./composer/PendingUploadsList";
import { uploadsTooLarge, usePendingAttachments } from "./composer/use-pending-attachments";
import { ReasoningEffortMenu } from "./composer/ReasoningEffortMenu";
import { SkillCommandChip, type SkillSelection } from "./composer/SkillCommandChip";
import { SlashSkillMenu } from "./composer/SlashSkillMenu";
import { useSlashSkill } from "./composer/use-slash-skill";
import { useSlotTap } from "./composer/use-slot-tap";
import { findMentionToken, useTokenPicker } from "./composer/use-token-picker";
import { useVoiceInput } from "./composer/use-voice-input";
import {
  VoiceInputButton,
  VoiceInputNotice,
  VoiceInputWaveform,
} from "./composer/VoiceInputControl";
import { VoiceInputSpokenText } from "./composer/VoiceInputSpokenText";
import { WorkspaceContextChips } from "./composer/WorkspaceContextChips";
import { ReplyBar } from "./reply/ReplyBar";
import {
  carriesFiles,
  useReplyDraft,
  type DraftComment,
  type ReplyTarget,
} from "./reply/reply-draft";
import {
  COMPOSER_HINT_KEYS,
  composerHints,
  pickComposerHint,
  type ComposerHint,
} from "./composer/composer-hints";
import { useHorizontalScrollRail } from "./HorizontalScrollRail";
import {
  clearNewChatDraft,
  currentAuthEpoch,
  loadNewChatDraft,
  type NewChatDraft,
  saveNewChatDraft,
} from "@/lib/new-chat-draft-storage";
import { clearSentChatDraft, NEW_CHAT_DRAFT } from "@/lib/chat-draft-storage";
import { randomUUID } from "@/lib/random-uuid";
import { chatSearchShortcutForPlatform } from "@/lib/chat-search-shortcut";
import type { DraftDeviceFolder } from "@/lib/device-folder";
import type { DictationStop } from "@/lib/voice-input/dictation";

export interface ChatComposerSnapshot {
  geminiRevision?: string;
  text: string;
  uploads: PendingUpload[];
  largeModelSelection?: string;
  reasoningEffort?: ReasoningEffort;
  projectPath: string;
  // Set only in draft mode, and only when no project is: the two exclude each other.
  deviceFolder?: DraftDeviceFolder;
  // Set only in draft mode when the user picked an `@app/agent` from the
  // mention menu. Active sessions inherit their agent from `pinnedAgentMention`
  // instead — `onSend` for those should ignore this field.
  agentMention?: AgentMention;
  // The structured skill selection (the `/` chip) is sent as the
  // turn's `skillName` field; `text` carries only the task.
  skillName?: string;
  // Sent as the turn's `inputId`, which the server records once per session.
  // Resending an unchanged draft after a failure reuses it, so a turn the server
  // accepted before the failure is returned rather than recorded twice.
  inputId?: string;
  // The comments this turn carries, sent as `comments` (docs/domains/chats.md#comment).
  comments?: DraftComment[];
  // The message this turn replies to, sent as `replyToMessageId` (and
  // `replyQuote` for a selection).
  replyTo?: ReplyTarget;
  // How a Concierge message meets a running turn, sent as `priority`. Unset,
  // it supersedes the turn ("now"); during a voice conversation it joins the
  // turn or waits for it ("next"), so the spoken reply is not cut off.
  priority?: "now" | "next";
}

export interface ChatComposerSendControls {
  /** Called as soon as a new session exists, even if posting its first turn fails. */
  onSessionCreated?: () => void;
  /** `null` means the browser cannot determine the multipart body size. */
  onUploadProgress: (progress: number | null) => void;
  /**
   * Aborted when the user cancels an attachment upload. Hosts must forward it
   * to `postSessionTurn` so the request actually stops, rather than leaving it
   * to run while the composer pretends it was cancelled.
   */
  signal: AbortSignal;
}

/** How {@link ChatComposerHandle.submit} sends text that was not typed in the field. */
export interface ChatComposerSubmitOptions {
  skillName?: string;
}

export interface ChatComposerHandle {
  focus: () => void;
  insertText: (text: string, options?: { focus?: boolean }) => void;
  setSkillSelection: (skill: SkillSelection | null) => void;
  addFiles: (files: File[]) => void;
  /**
   * Send a turn immediately with the given text, bypassing the textarea state.
   * Used by "start"-mode quick entries: it synthesizes a snapshot from the
   * provided text plus the composer's *current* selections (model /
   * project / reasoning / skill) so a programmatic send is as faithful as a
   * user-typed one. No-op while the composer is busy or the turn is empty.
   */
  submit: (text: string, opts?: ChatComposerSubmitOptions) => void;
  /**
   * Read the per-turn metadata (reasoning) the composer would currently send.
   * Used by non-composer submit paths (e.g. inline app component results) to
   * align with what onSend would emit, so server doesn't silently fall back to
   * the stored reasoning effort.
   */
  getMetadataSnapshot: () => {
    reasoningEffort?: ReasoningEffort;
  };
  /**
   * Stops listening, as the voice control's stop does, and keeps the heard
   * text in the field. Ends a voice conversation too. For a host about to
   * hide the composer.
   */
  stopVoiceInput: () => void;
  /** Starts a voice conversation in this chat, from the guardian's click. Only a Concierge chat's field holds one. */
  startVoiceConversation?: () => void;
}

export interface ChatComposerProps {
  persistNewChatDraft?: boolean;
  // The open chat whose draft the field keeps. Unset for a chat not made yet,
  // whose draft `persistNewChatDraft` keeps.
  chatId?: string | null;
  // Whether the project picker is shown (typically only in draft mode).
  showProjectSelector?: boolean;
  // Whether the large-model picker is shown.
  showModelSelector?: boolean;
  newWebChat?: boolean;
  openCodeChat?: boolean;
  // An open chat's own model pick. When set, the picker shows and changes it,
  // and sends carry no selection: the chat stores it. A draft leaves it unset,
  // so the picker edits the default for new chats.
  // `autoModel` is the model the chat runs on Auto, which its row names.
  chatModelSelection?: {
    value: string;
    onChange: (next: string) => void;
    autoModel?: string | null;
  };
  // A task chat: its depth decides its model and effort, so they show as a
  // plain label in place of the menus, and sends carry `effort`, the chat's
  // own when it stores one. Unset, the menus edit the chat's model and the
  // dashboard's effort.
  // `model` names the model its next turn runs, when the chat's read says.
  taskRunsAt?: { effort: ReasoningEffort; model?: string; depth?: string | null };
  // The effort menu takes no pick, as while an open chat is still read.
  effortLocked?: boolean;
  // Seed for the draft project name. Honored once at mount and again when it
  // changes from undefined → defined (i.e., transitioning into a new draft).
  initialProjectName?: string;
  // Seed for the draft device folder, e.g. "New chat in this folder" in the
  // sidebar. Same timing as initialProjectName, and it wins over both the
  // project and a saved draft.
  initialDeviceFolder?: DraftDeviceFolder;
  // Pinned agent for an active session — once set, the chip is non-removable
  // and the `@` menu is suppressed (session is locked to this agent).
  pinnedAgentMention?: AgentMention | null;
  // Optional seed for draft mode. When provided (and the composer is not
  // locked) it pre-selects the agent chip so callers navigating into the
  // draft composer can pre-target a specific agent (e.g. the "chat with
  // agent" affordance on the apps page).
  initialAgentMention?: AgentMention | null;
  // Lock agent selection without showing a chip. Used by active sessions that
  // defaulted to `main` (no `pinnedAgentMention`) — the agent is still fixed
  // for the session's lifetime, so the `@` menu must stay suppressed.
  lockAgentMention?: boolean;
  // Streaming-aware affordances. When `isStreaming` is true and `onStop` is
  // provided, a Stop button shows next to Send.
  isStreaming?: boolean;
  onStop?: () => void;
  // Error banner above the input.
  streamError?: string | ChatErrorNotice | null;
  // Why typing is off right now: a card in the transcript is the only way to
  // answer. While set, a locked strip with this text stands where the box
  // was, so the state reads at a glance. Null or undefined keeps the composer
  // open. The box stays mounted but hidden, so its draft and measurements
  // survive the lock.
  lockedReason?: string | null;
  // Styling for the input box itself (border, surface, padding, blur). The
  // composer owns the box so the pre-send chip row can sit *outside* it; each
  // mount passes its own box look (the floating composer adds backdrop-blur).
  boxClassName?: string;
  // A box for plain text only, for a chat whose other end is not one of Rome's
  // agents (an assistant's chat): no attachments, reasoning effort,
  // workspace chips or `/` skills, none of which reach it.
  textOnly?: boolean;
  // Replaces the default placeholder.
  placeholder?: string;
  /** What the user may well write next, for the empty field to offer. */
  suggestion?: string | null;
  // Called when the user submits. The composer clears text immediately but
  // keeps uploading attachments visible until this promise settles. If it
  // rejects, the submitted inputs remain available for a retry.
  onSend: (
    snapshot: ChatComposerSnapshot,
    controls: ChatComposerSendControls,
  ) => void | Promise<void>;
}

// The empty input is one line box tall, expressed as `1lh` so it resolves
// against whatever `text-composer` currently is rather than restating the role's
// px here. The textarea carries no vertical padding, so that leaves the box's
// own `p-4` as the only inset above the text and the empty composer reads
// symmetric top to bottom. `min-height` outranks the height the resize below
// writes, which is why the floor lives in CSS and the resize only caps.
//
// It is a backstop rather than the only thing holding that height: `rows={1}`
// gives the element a one-line content box, so the `scrollHeight` the resize
// measures never reads below one line either. An engine too old for the `lh`
// unit drops the declaration and still lands on the same height.
const TEXTAREA_MIN_HEIGHT = "1lh";

/** The model a chat's next turn runs, as its model menu names it: Auto's resolved model, else Auto. */
function runsOnModel(
  value: string | undefined,
  autoModelName: string | null,
  t: TFunction<"chat">,
): string {
  const option = LARGE_MODEL_OPTIONS.find((o) => o.id === value);
  if (option && option.model !== null)
    return modelOptionLabel(option, t("modelSelector.options.auto"));
  return autoModelName ?? t("modelSelector.options.auto");
}

const ChatComposerImpl = forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposer(
  {
    persistNewChatDraft = false,
    chatId,
    showProjectSelector = false,
    showModelSelector = false,
    newWebChat = false,
    openCodeChat = false,
    chatModelSelection,
    taskRunsAt,
    effortLocked = false,
    initialProjectName,
    initialDeviceFolder,
    pinnedAgentMention = null,
    initialAgentMention = null,
    lockAgentMention = false,
    isStreaming = false,
    onStop,
    streamError,
    lockedReason = null,
    boxClassName,
    textOnly: plainText = false,
    placeholder,
    suggestion,
    onSend,
  },
  ref,
) {
  const { t } = useTranslation("chat");
  const replyDraft = useReplyDraft();

  const [{ storedDraft, authEpoch }] = useState(() => {
    const authEpoch = persistNewChatDraft ? currentAuthEpoch() : null;
    return { authEpoch, storedDraft: persistNewChatDraft ? loadNewChatDraft() : null };
  });
  const draft = useChatDraft(chatId, storedDraft?.text);
  const { text: inputText, setText: setInputText, sendEnded, save: saveDraft } = draft;
  const sessionCreatedRef = useRef(false);
  // The send-time clear must not re-save the unchanged context in its effect.
  const skipNextDraftSaveRef = useRef(false);
  const {
    uploads: pendingUploads,
    set: setPendingUploads,
    removeSent: removeSentUploads,
    inFlight: uploadInFlight,
    inFlightRef: uploadInFlightRef,
    progress: uploadProgress,
    add: attachFiles,
    remove: removePendingUpload,
    cancel: cancelUpload,
    track: trackUpload,
  } = usePendingAttachments(draft.saved?.uploads ?? storedDraft?.uploads);

  // Bind the draft to the login at selection, not a later status refresh.
  const pickedRevision = useRef<string | undefined>(undefined);
  const [largeModelSelection, setLargeModelSelection] = useState(DEFAULT_LARGE_MODEL_SELECTION);
  const textOnly =
    plainText || openCodeChat || (newWebChat && !!openCodeCandidate(largeModelSelection));
  const addPendingFiles = useCallback(
    (files: File[]) => {
      if (!textOnly) attachFiles(files);
    },
    [textOnly, attachFiles],
  );
  // When `pinnedAgentMention` is set, the session is already bound to an
  // agent — the `@` menu and the local draftAgentMention are inert.
  const [draftAgentMention, setDraftAgentMention] = useState<AgentMention | null>(
    () => initialAgentMention ?? storedDraft?.agentMention ?? null,
  );
  // Reset draft mention whenever the host transitions us into a pinned or
  // locked session — the session's bound agent wins. `lockAgentMention` covers
  // the default-to-main case where no chip is shown but the agent is still
  // fixed for the session.
  const agentMentionLocked = pinnedAgentMention !== null || lockAgentMention;
  const allowMentionPicker = !agentMentionLocked && !openCodeCandidate(largeModelSelection);
  const mentionPicker = useTokenPicker({
    findToken: findMentionToken,
    enabled: allowMentionPicker,
  });
  const closeMentionPicker = mentionPicker.close;
  useEffect(() => {
    if (agentMentionLocked) {
      setDraftAgentMention(null);
      closeMentionPicker();
    }
  }, [agentMentionLocked, closeMentionPicker]);
  const effectiveMention = pinnedAgentMention ?? draftAgentMention;
  const coarsePointer = useCoarsePointer();

  // The empty box shows one hint, picked again on each send rather than on a
  // timer. The set of hints changes when a draft becomes a chat or the pointer
  // changes; the shown one stays while it still applies.
  const hints = useMemo(
    () =>
      composerHints({
        draft: !agentMentionLocked,
        textOnly,
        projectSelector: showProjectSelector,
        coarsePointer,
      }),
    [agentMentionLocked, textOnly, showProjectSelector, coarsePointer],
  );
  const [hint, setHint] = useState<ComposerHint>(() => pickComposerHint(hints, null));
  useEffect(() => {
    setHint((current) => (hints.includes(current) ? current : pickComposerHint(hints, current)));
  }, [hints]);

  const [draftSkill, setDraftSkill] = useState<SkillSelection | null>(
    () => draft.saved?.skill ?? storedDraft?.skill ?? null,
  );
  // An open chat keeps its attachments and skill; a new chat keeps them in its own draft below.
  useSaveDraftField(saveDraft, "uploads", pendingUploads);
  useSaveDraftField(saveDraft, "skill", draftSkill);

  const { data: settings } = useSettings();
  const { data: defaults } = useDefaultProvider();
  const autoModelName = useAutoModelName(chatModelSelection, draftAgentMention !== null);
  const invalidateSettings = useInvalidateSettings();
  const toolbarRail = useHorizontalScrollRail(`${showProjectSelector}:${showModelSelector}`);
  // Persisted preferences are seeded from settings on first load, then owned
  // locally so the picker reflects the user's in-session choice immediately
  // (the save round-trip + invalidation lands afterwards).
  const [dashboardEffort, setDashboardEffort] = useState<ReasoningEffort>(DEFAULT_REASONING_EFFORT);
  // What the menu shows and a send carries: the chat's own effort, else the dashboard's.
  const menuEffort =
    openCodeChat || (newWebChat && openCodeCandidate(largeModelSelection))
      ? undefined
      : (taskRunsAt?.effort ?? dashboardEffort);
  const reasoningEffort = effortLocked ? undefined : menuEffort;
  const seededFromSettingsRef = useRef(false);
  useEffect(() => {
    if (!settings || seededFromSettingsRef.current) return;
    const stored = settings.webchatLargeModel;
    if (typeof stored === "string") {
      setLargeModelSelection((current) =>
        openCodeCandidate(current) ? current : (canonicalModelSelection(stored) ?? stored),
      );
    }
    if (isReasoningEffort(settings.webchatReasoningEffort)) {
      setDashboardEffort(settings.webchatReasoningEffort);
    }
    seededFromSettingsRef.current = true;
  }, [settings]);
  // An app can start a new agent draft without remounting the composer.
  useEffect(() => {
    if (effectiveMention && openCodeCandidate(largeModelSelection)) {
      const stored = canonicalModelSelection(settings?.webchatLargeModel);
      setLargeModelSelection(
        stored && !openCodeCandidate(stored) ? stored : DEFAULT_LARGE_MODEL_SELECTION,
      );
    }
  }, [effectiveMention, largeModelSelection, settings?.webchatLargeModel]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [reasoningMenuOpen, setReasoningMenuOpen] = useState(false);

  const [draftProjectName, setDraftProjectName] = useState(() =>
    initialDeviceFolder
      ? DEFAULT_PROJECT_NAME
      : initialProjectName?.trim() || storedDraft?.projectPath || DEFAULT_PROJECT_NAME,
  );
  // A project and a device folder exclude each other: a project the composer
  // opens with wins over a folder left in the saved draft.
  const [draftDeviceFolder, setDraftDeviceFolder] = useState<DraftDeviceFolder | null>(
    () =>
      initialDeviceFolder ??
      (initialProjectName?.trim() ? null : (storedDraft?.deviceFolder ?? null)),
  );
  const locations = useChatLocations(showProjectSelector);
  const projectCatalog = locations.query.data?.projects ?? null;
  const locationsError = locations.query.error;
  const loadError =
    locationsError && !locations.query.data
      ? locationsError instanceof ChatApiError && locationsError.message
        ? locationsError.message
        : t("project.errors.loadFailed")
      : null;
  // Errors that need a composer-level banner even when the project picker
  // isn't rendered (e.g. /api/settings save failures in an embed that opts
  // out of `showProjectSelector`).
  const [composerError, setComposerError] = useState<string | null>(null);
  const [draftProjectMenuOpen, setDraftProjectMenuOpen] = useState(false);
  const [projectSearchQuery, setProjectSearchQuery] = useState("");

  const newChatDraft = useCallback(
    (text: string): NewChatDraft => ({
      version: 1,
      text,
      projectPath: draftProjectName,
      agentMention: draftAgentMention,
      skill: draftSkill,
      ...(draftDeviceFolder ? { deviceFolder: draftDeviceFolder } : {}),
      uploads: pendingUploads,
    }),
    [draftProjectName, draftDeviceFolder, draftAgentMention, draftSkill, pendingUploads],
  );
  const { keep: keepChatDraft } = draft;
  const keepDraft = useCallback(
    (text: string, stop?: DictationStop) => {
      keepChatDraft(text, stop);
      if (persistNewChatDraft && !sessionCreatedRef.current) {
        saveNewChatDraft(newChatDraft(text), authEpoch);
      }
    },
    [keepChatDraft, persistNewChatDraft, newChatDraft, authEpoch],
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const callRunning = useVoiceCallSelect((call) => call.active);
  const voice = useVoiceInput({
    textareaRef,
    value: inputText,
    setValue: setInputText,
    notice: draft.notice,
    setNotice: draft.setNotice,
    keepDraft,
    onSend: () => void runSendRef.current(),
  });
  const runSendRef = useRef<() => Promise<void>>(async () => {});
  const voiceActiveRef = useRef(false);
  voiceActiveRef.current = voice.active;
  const attachmentTrayRef = useRef<HTMLDivElement>(null);
  const [textareaMaxHeight, setTextareaMaxHeight] = useState(TEXTAREA_MAX_HEIGHT);

  useLayoutEffect(() => {
    const tray = attachmentTrayRef.current;
    if (!tray) return;
    // Attachments share the text area's height budget so previews cannot push
    // the toolbar below the viewport when the draft already fills the input.
    const measure = () => {
      setTextareaMaxHeight(Math.max(0, TEXTAREA_MAX_HEIGHT - tray.getBoundingClientRect().height));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(tray);
    return () => observer.disconnect();
  }, []);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const skillPicker = useSlashSkill({
    inputText,
    setInputText,
    setDraftSkill,
    textareaRef,
    uploadInFlightRef,
    enabled: !textOnly,
  });
  // The last failed send, kept until a send succeeds.
  const failedSendRef = useRef<{
    inputId: string;
    text: string;
    uploads: PendingUpload[];
    skill: SkillSelection | null;
    /** The comments it carried, as they are sent. */
    comments: string;
  } | null>(null);

  // Resize the textarea to fit its content. The `onInput` handler below also
  // runs this math, but only on user typing — programmatic clears (e.g. the
  // optimistic reset in `runSend` after a send) don't fire `input`, so the
  // box would otherwise stay at its previous (potentially maxed-out) height
  // and not shrink back to a single line. We mirror the onInput math here
  // and let React re-apply it after every value change.
  // A hidden box measures zero, so a locked composer waits and resizes again
  // once the lock lifts.
  const locked = lockedReason !== null && lockedReason !== undefined;
  // A lock hides the field and its voice control, so listening ends with it.
  const stopVoice = voice.stop;
  useEffect(() => {
    if (locked) stopVoice();
  }, [locked, stopVoice]);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || locked) return;
    clampTextareaHeight(el, textareaMaxHeight);
  }, [inputText, textareaMaxHeight, locked]);

  // The composer's menus render outside the box, so hiding it leaves an open
  // one on screen. Close them as the lock engages.
  useEffect(() => {
    if (!locked) return;
    closeMentionPicker();
    skillPicker.close();
    setModelMenuOpen(false);
    setReasoningMenuOpen(false);
    setDraftProjectMenuOpen(false);
  }, [locked]);

  // Whether the textarea held focus when the current Send press began.
  const textareaFocusedAtPressRef = useRef(false);

  useEffect(() => {
    if (!initialProjectName) return;
    setDraftProjectName(initialProjectName.trim());
    setDraftDeviceFolder(null);
  }, [initialProjectName]);
  useEffect(() => {
    if (!initialDeviceFolder) return;
    setDraftDeviceFolder(initialDeviceFolder);
    setDraftProjectName(DEFAULT_PROJECT_NAME);
  }, [initialDeviceFolder]);
  useEffect(() => {
    if (initialAgentMention && !agentMentionLocked) setDraftAgentMention(initialAgentMention);
  }, [initialAgentMention, agentMentionLocked]);

  const previewText = voice.preview?.value;
  useEffect(() => {
    if (!persistNewChatDraft || sessionCreatedRef.current) return;
    if (skipNextDraftSaveRef.current) {
      skipNextDraftSaveRef.current = false;
      return;
    }
    // While voice input is on, the draft's text is the field's with the heard words in.
    saveNewChatDraft(newChatDraft(previewText ?? inputText), authEpoch);
  }, [persistNewChatDraft, authEpoch, inputText, previewText, newChatDraft]);

  useLayoutEffect(() => {
    if (!persistNewChatDraft) return;
    const el = textareaRef.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // Only a draft's first send carries the pick; an open chat has stored it.
  const draftModelSelection =
    showModelSelector && !chatModelSelection ? largeModelSelection : undefined;

  const allowOpenCode =
    newWebChat && !effectiveMention && !draftSkill && !draftDeviceFolder && !pendingUploads.length;
  const updateLargeModelSelection = useCallback(
    async (next: string) => {
      if (uploadInFlightRef.current) return;
      if (openCodeCandidate(next) && !allowOpenCode) return;
      pickedRevision.current = openCodeCandidate(next)
        ? defaults?.geminiPilot?.revision
        : undefined;
      setLargeModelSelection(next);
      setComposerError(null);
      if (openCodeCandidate(next)) return;
      const ok = await saveSetting("webchatLargeModel", next).catch(() => false);
      if (!ok) {
        setComposerError(t("modelSelector.saveFailed"));
      }
      invalidateSettings();
    },
    [t, invalidateSettings, allowOpenCode, defaults?.geminiPilot?.revision],
  );

  const updateReasoningEffort = useCallback(
    async (next: ReasoningEffort) => {
      if (uploadInFlightRef.current) return;
      setDashboardEffort(next);
      setComposerError(null);
      const ok = await saveSetting("webchatReasoningEffort", next).catch(() => false);
      if (!ok) {
        setComposerError(t("reasoningEffort.saveFailed"));
      }
      invalidateSettings();
    },
    [t, invalidateSettings],
  );

  const projectCreator = useProjectCreator({
    menuOpen: draftProjectMenuOpen,
    blocked: () => uploadInFlightRef.current,
    onCreated: (project) => {
      setProjectSearchQuery("");
      setDraftProjectName(project.name);
      setDraftDeviceFolder(null);
      setDraftProjectMenuOpen(false);
    },
  });

  const invokeOnSend = useCallback(
    (snapshot: ChatComposerSnapshot, clearDraftOnAdoption = false) =>
      trackUpload(
        snapshot.uploads,
        (controls) =>
          onSend(snapshot, {
            ...controls,
            onSessionCreated: () => {
              sessionCreatedRef.current = true;
              if (clearDraftOnAdoption && textareaRef.current) clearNewChatDraft();
            },
          }),
        carriesFiles(snapshot.uploads, snapshot.comments),
      ),
    [onSend, trackUpload],
  );

  useImperativeHandle(
    ref,
    () => ({
      focus: () => textareaRef.current?.focus(),
      insertText: (text: string, options?: { focus?: boolean }) => {
        // The field is the dictation's while it listens.
        if (uploadInFlightRef.current || voiceActiveRef.current) return;
        setInputText(text);
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          clampTextareaHeight(el, textareaMaxHeight);
          if (options?.focus !== false) el.focus();
          el.setSelectionRange(text.length, text.length);
        });
      },
      setSkillSelection: (skill: SkillSelection | null) => {
        if (uploadInFlightRef.current) return;
        setDraftSkill(skill);
        skillPicker.close();
      },
      addFiles: addPendingFiles,
      submit: (text: string, opts?: ChatComposerSubmitOptions) => {
        if (uploadInFlightRef.current) return;
        const trimmed = text.trim();
        const skillName = opts?.skillName ?? draftSkill?.name;
        if (!trimmed && pendingUploads.length === 0 && !skillName) return;
        const snapshot: ChatComposerSnapshot = {
          text: trimmed,
          uploads: pendingUploads,
          largeModelSelection: draftModelSelection,
          ...(openCodeCandidate(draftModelSelection) && { geminiRevision: pickedRevision.current }),
          reasoningEffort,
          projectPath: draftProjectName,
          deviceFolder: draftDeviceFolder ?? undefined,
          agentMention: draftAgentMention ?? undefined,
          skillName,
        };
        void invokeOnSend(snapshot)
          .then(() => {
            removeSentUploads(snapshot.uploads);
            // A new chat's draft no longer follows the tray once the send made the chat.
            if (persistNewChatDraft)
              clearSentChatDraft(NEW_CHAT_DRAFT, { uploads: snapshot.uploads });
          })
          .catch(() => {
            // The imperative submit path leaves its inputs in place, so the
            // parent error banner is sufficient and the turn remains retryable.
          });
      },
      getMetadataSnapshot: () => ({
        reasoningEffort,
      }),
      stopVoiceInput: voice.stop,
    }),
    [
      voice.stop,
      addPendingFiles,
      removeSentUploads,
      textareaMaxHeight,
      reasoningEffort,
      draftSkill,
      pendingUploads,
      draftModelSelection,
      draftProjectName,
      draftDeviceFolder,
      draftAgentMention,
      onSend,
      invokeOnSend,
      persistNewChatDraft,
    ],
  );

  const handleFileSelection = (event: React.ChangeEvent<HTMLInputElement>) => {
    addPendingFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  };

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!textOnly) pasteFiles(event, addPendingFiles);
    },
    [addPendingFiles, textOnly],
  );

  const runSend = useCallback(async () => {
    if (locked || uploadInFlight || uploadInFlightRef.current || voice.active) return;
    // A skill chip alone is a sendable turn — the server-expanded prompt asks
    // the agent to read the skill and ask what to do with it.
    const comments = replyDraft?.comments ?? [];
    if (!inputText.trim() && pendingUploads.length === 0 && !draftSkill && comments.length === 0)
      return;
    if (uploadsTooLarge(pendingUploads) || (textOnly && carriesFiles(pendingUploads, comments)))
      return;

    const text = inputText.trim();
    // An edited comment is a new message, so it takes a new input id.
    const sentComments = JSON.stringify(comments);
    // The textarea holds the untrimmed value; compare against that when
    // deciding whether the user edited the box during an upload.
    const rawText = inputText;
    const uploads = pendingUploads;
    const skill = draftSkill;
    const failed = failedSendRef.current;
    const inputId =
      failed &&
      failed.text === text &&
      failed.uploads === uploads &&
      failed.skill === skill &&
      failed.comments === sentComments
        ? failed.inputId
        : randomUUID();
    const snapshot: ChatComposerSnapshot = {
      text,
      uploads,
      largeModelSelection: draftModelSelection,
      ...(openCodeCandidate(draftModelSelection) && { geminiRevision: pickedRevision.current }),
      reasoningEffort,
      projectPath: draftProjectName,
      deviceFolder: draftDeviceFolder ?? undefined,
      // Pinned sessions ignore this; draft hosts read it to lock the new
      // session to the picked agent.
      agentMention: draftAgentMention ?? undefined,
      skillName: skill?.name,
      inputId,
      replyTo: replyDraft?.target ?? undefined,
      comments,
    };

    // A text-only turn clears optimistically — it is accepted or rejected in
    // one round trip, so the input wipes immediately and is restored on
    // failure. A turn carrying attachments keeps its text on screen for the
    // whole upload instead: the request is long enough to cancel, and wiping
    // text the user may still be reading (or about to cancel) reads as loss.
    // It clears only once the server has accepted the turn.
    voice.dismissNotice();
    const clearsOptimistically = !carriesFiles(uploads, comments);
    if (persistNewChatDraft) {
      clearNewChatDraft();
      skipNextDraftSaveRef.current = clearsOptimistically && (inputText !== "" || skill !== null);
    }
    // The draft's change count once this send cleared it: a failed send
    // puts its reply back only if the guardian changed nothing since.
    let clearedAt: number | undefined;
    if (clearsOptimistically) {
      setInputText("");
      setPendingUploads([]);
      setDraftSkill(null);
      clearedAt = replyDraft?.clear();
    }
    setHint((current) => pickComposerHint(hints, current));
    try {
      await invokeOnSend(snapshot, persistNewChatDraft);
      failedSendRef.current = null;
      if (!clearsOptimistically) {
        // A comment or reply picked while the upload ran was not sent, so it stays.
        replyDraft?.clearSent?.(snapshot.replyTo, comments);
        removeSentUploads(uploads);
        setDraftSkill((current) => (current === skill ? null : current));
        // Anything typed during the upload is newer than what was sent, so it
        // survives; only the exact text that went out is cleared.
        setInputText((current) => (current === rawText ? "" : current));
        sendEnded({ text: rawText, uploads, skill, reply: snapshot.replyTo, comments }, true);
      }
    } catch {
      failedSendRef.current = { inputId, text, uploads, skill, comments: sentComments };
      // Before the returns below: the field may be gone, but the chat keeps it.
      if (clearsOptimistically)
        sendEnded(
          { text: persistNewChatDraft ? rawText : text, skill, reply: snapshot.replyTo, comments },
          false,
        );
      // Words dictated while the send was pending are newer than what failed,
      // though they are not in the field's value until listening ends.
      const newer = Boolean(textareaRef.current?.value) || voiceActiveRef.current;
      const failedDraft: NewChatDraft = {
        version: 1,
        text: rawText,
        projectPath: draftProjectName,
        agentMention: draftAgentMention,
        skill,
        ...(draftDeviceFolder ? { deviceFolder: draftDeviceFolder } : {}),
        uploads,
      };
      // New chat cleared its draft as an upload's send started. When the page
      // was left meanwhile and no chat was made, the message goes back there,
      // unless a newer draft took its place.
      if (
        persistNewChatDraft &&
        !textareaRef.current &&
        !clearsOptimistically &&
        !sessionCreatedRef.current &&
        !loadNewChatDraft()
      ) {
        saveNewChatDraft(failedDraft, authEpoch);
      }
      if (persistNewChatDraft && (!textareaRef.current || (clearsOptimistically && newer))) return;
      // A failed turn in an adopted session belongs there, not in New chat.
      if (persistNewChatDraft && !sessionCreatedRef.current) {
        saveNewChatDraft(failedDraft, authEpoch);
      }
      if (clearsOptimistically) {
        // Text typed while the send was pending survives a failure; only an
        // empty field takes the failed text back.
        setInputText((current) =>
          current === "" && !voiceActiveRef.current
            ? persistNewChatDraft
              ? rawText
              : text
            : current,
        );
        setPendingUploads(uploads);
        setDraftSkill(skill);
        if (snapshot.replyTo || comments.length > 0) {
          replyDraft?.restore(snapshot.replyTo, clearedAt, comments);
        }
      }
      // Nothing to restore otherwise — a cancelled or failed upload never
      // cleared the text or the attachment tray in the first place.
    }
  }, [
    sendEnded,
    textOnly,
    persistNewChatDraft,
    authEpoch,
    inputText,
    pendingUploads,
    setPendingUploads,
    removeSentUploads,
    draftSkill,
    draftModelSelection,
    reasoningEffort,
    draftProjectName,
    draftDeviceFolder,
    draftAgentMention,
    uploadInFlight,
    invokeOnSend,
    hints,
    locked,
    replyDraft,
    voice.active,
  ]);
  runSendRef.current = runSend;

  const handleTextareaChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (uploadInFlightRef.current) return;
    const value = event.target.value;
    voice.noticeEdited();
    setInputText(value);
    const cursor = event.target.selectionEnd ?? value.length;
    mentionPicker.update(value, cursor);
    skillPicker.update(value, cursor);
  };

  const handleTextareaSelect = (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    const cursor = el.selectionEnd ?? el.value.length;
    mentionPicker.update(el.value, cursor);
    skillPicker.update(el.value, cursor);
  };

  const acceptMention = useCallback(
    (mention: AgentMention) => {
      if (uploadInFlightRef.current) return;
      // Splice out the `@<query>` token that triggered the menu so the chip
      // becomes the single source of truth for "which agent."
      const token = mentionPicker.token;
      if (token) {
        const el = textareaRef.current;
        const cursor = el?.selectionEnd ?? inputText.length;
        const before = inputText.slice(0, token.start);
        const after = inputText.slice(cursor);
        // Collapse the join so we don't leave a stray double-space when the
        // mention sat between two words.
        const joined =
          before.length > 0 && after.length > 0 && !/\s$/.test(before) && !/^\s/.test(after)
            ? before + " " + after
            : before + after;
        setInputText(joined);
        requestAnimationFrame(() => {
          const t = textareaRef.current;
          if (!t) return;
          const next = before.length;
          t.focus();
          t.setSelectionRange(next, next);
        });
      }
      setDraftAgentMention(mention);
      closeMentionPicker();
    },
    [inputText, mentionPicker.token, closeMentionPicker],
  );

  const hasContent =
    Boolean(inputText.trim()) ||
    pendingUploads.length > 0 ||
    Boolean(draftSkill) ||
    Boolean(replyDraft?.comments?.length);
  const suggested = usePromptSuggestion({
    textareaRef,
    suggestion,
    idle:
      !hasContent &&
      !inputText &&
      !replyDraft?.target &&
      !uploadInFlight &&
      !voice.active &&
      !locked,
  });

  // Stop is not bound to Enter, so it cannot race a finishing stream.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) =>
    handleFieldKeyDown(e, {
      menus: [skillPicker, mentionPicker, suggested],
      replyDraft,
      enterSends: !coarsePointer,
      voice,
      send: () => void runSend(),
    });

  const draftProject = projectCatalog?.projects.find((p) => p.name === draftProjectName);
  const draftProjectLabel = draftProject
    ? (draftProject.displayName ?? getProjectDisplayName(draftProject.name))
    : getProjectDisplayName(draftProjectName);

  // An in-flight upload renders the cancel control in this slot instead, so the
  // send label never has to describe one.
  const sendActionLabel = isStreaming
    ? t("composer.sendWhileRunningTitle")
    : t("composer.sendTitle");
  const showCancelUpload = uploadInFlight;
  const tapSlot = useSlotTap();
  const cancelUploadLabel = t("composer.cancelUpload");

  return (
    <>
      <ComposerStreamError error={streamError} />
      {/* Pre-send chip tray: tucked *behind* the box, peeking out the TOP (z-0
          under the box's z-10). Bottom corners are square and the overlap (-mb-8)
          clears the box's rounded-16 corner zone, so no tray corner shows in the
          gap; only the top chip row (rounded-t-16) peeks. Scrolls horizontally
          on overflow. */}
      <div className="relative z-0 -mb-8 flex items-center gap-2 overflow-x-auto rounded-t-16 border border-border bg-surface-muted/65 px-4 pb-10 pt-2 backdrop-blur-md [scrollbar-width:none] [&::-webkit-scrollbar]:hidden supports-[backdrop-filter]:bg-surface-muted/45 empty:hidden">
        {effectiveMention && (
          // Its × clears a removable draft mention.
          <AgentMentionChip
            mention={effectiveMention}
            pinned={pinnedAgentMention !== null}
            onRemove={
              uploadInFlight || pinnedAgentMention ? undefined : () => setDraftAgentMention(null)
            }
          />
        )}
        {draftSkill && (
          <SkillCommandChip
            skill={draftSkill}
            onRemove={uploadInFlight ? undefined : () => setDraftSkill(null)}
          />
        )}
        {textOnly ? null : <WorkspaceContextChips />}
      </div>
      {locked ? (
        <div
          role="status"
          data-chat-composer-locked
          className="relative z-10 flex items-center gap-3 rounded-16 border border-border bg-muted px-4 py-3 text-ui text-foreground"
        >
          <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">{lockedReason}</span>
        </div>
      ) : null}
      <form
        data-chat-composer-box
        hidden={locked}
        className={cn("@container/composer relative z-10", boxClassName)}
        onSubmit={(event) => event.preventDefault()}
      >
        {composerError && (
          <Alert variant="destructive" className="mb-3 px-3 py-2">
            <AlertDescription>{composerError}</AlertDescription>
          </Alert>
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileSelection}
        />
        <ReplyBar />
        <VoiceInputNotice notice={voice.notice} asking={voice.asking} />
        {/* flow-root keeps the tray's bottom margin inside this box, so the
            measured height is the full space the tray takes from the input. */}
        <div ref={attachmentTrayRef} data-attachment-tray className="flow-root">
          <PendingUploadsList
            uploads={pendingUploads}
            onRemove={removePendingUpload}
            disabled={uploadInFlight}
            uploadProgress={uploadInFlight ? uploadProgress : undefined}
          />
        </div>
        {/* A wide composer keeps Send at the end of the toolbar row. A narrow
            one moves Send up beside the input and gives the toolbar a whole
            row that scrolls sideways, so no control wraps onto a row of its
            own. While voice input is on, the field takes the whole first row at
            every width, and the waveform takes the toolbar's place beside the
            voice control and Send. */}
        <div
          className={cn(
            "grid grid-cols-[minmax(0,1fr)_auto] gap-2 [grid-template-areas:'input_input'_'tools_send']",
            !voice.active &&
              "@max-[28rem]/composer:[grid-template-areas:'input_send'_'tools_tools']",
          )}
        >
          <div className="[grid-area:input] @max-[28rem]/composer:self-center">
            <SlashSkillMenu
              ref={skillPicker.menuRef}
              open={skillPicker.open && !uploadInFlight}
              onOpenChange={(next) => {
                if (uploadInFlightRef.current) return;
                skillPicker.onOpenChange(next);
              }}
              query={skillPicker.query}
              onSelect={skillPicker.accept}
              anchor={
                <div className="relative">
                  <AgentMentionMenu
                    ref={mentionPicker.menuRef}
                    open={mentionPicker.open && allowMentionPicker && !uploadInFlight}
                    onOpenChange={(next) => {
                      if (uploadInFlightRef.current) return;
                      mentionPicker.onOpenChange(next);
                    }}
                    query={mentionPicker.query}
                    onSelect={acceptMention}
                    anchor={
                      <textarea
                        ref={textareaRef}
                        value={inputText}
                        onChange={handleTextareaChange}
                        onSelect={handleTextareaSelect}
                        onKeyDown={handleKeyDown}
                        onPaste={handlePaste}
                        placeholder={
                          suggested.text ??
                          placeholder ??
                          (pendingUploads.length > 0
                            ? t("composer.placeholderWithUploads")
                            : t(COMPOSER_HINT_KEYS[hint], {
                                shortcut: chatSearchShortcutForPlatform(),
                              }))
                        }
                        rows={1}
                        className={cn(
                          "block w-full resize-none border-0 bg-transparent text-composer text-foreground placeholder:text-subtle-foreground focus:outline-none focus:ring-0",
                          suggested.text && SUGGESTED_PLACEHOLDER,
                        )}
                        style={{
                          minHeight: TEXTAREA_MIN_HEIGHT,
                          maxHeight: `${textareaMaxHeight}px`,
                        }}
                        onInput={(e) =>
                          clampTextareaHeight(e.target as HTMLTextAreaElement, textareaMaxHeight)
                        }
                        disabled={uploadInFlight}
                        readOnly={voice.active}
                      />
                    }
                  />
                  <PromptSuggestion text={suggested.text} />
                  <VoiceInputSpokenText textareaRef={textareaRef} preview={voice.preview} />
                </div>
              }
            />
          </div>
          <div
            {...toolbarRail.props}
            data-chat-composer-toolbar
            className={cn(
              "flex min-w-0 flex-wrap items-center gap-2 [grid-area:tools] [mask-image:var(--scroll-fade-mask)] [-webkit-mask-image:var(--scroll-fade-mask)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @max-[28rem]/composer:-m-1 @max-[28rem]/composer:flex-nowrap @max-[28rem]/composer:overflow-x-auto @max-[28rem]/composer:overscroll-x-contain @max-[28rem]/composer:p-1",
              // Out of the way while voice input is on; the waveform takes its place.
              voice.active && "hidden",
            )}
          >
            {textOnly ? null : (
              <ComposerAddMenu
                textareaRef={textareaRef}
                // The menu renders outside the box, so a lock has to close it.
                disabled={uploadInFlight || locked}
                slashDisabled={voice.active}
                onAddFiles={() => fileInputRef.current?.click()}
                onSlashCommands={skillPicker.typeSlash}
              />
            )}
            {showProjectSelector && (
              <ProjectSelector
                ref={projectMenuRef}
                disabled={uploadInFlight}
                t={t}
                projectCatalog={projectCatalog}
                projectsLoading={locations.query.isPending}
                projectsError={projectCreator.error ?? loadError}
                devices={locations.query.data?.devices ?? null}
                draftProjectName={draftProjectName}
                draftProjectLabel={draftProjectLabel}
                defaultProjectName={DEFAULT_PROJECT_NAME}
                menuOpen={draftProjectMenuOpen}
                searchQuery={projectSearchQuery}
                setSearchQuery={setProjectSearchQuery}
                {...projectCreator.selectorProps}
                onToggleMenu={async () => {
                  if (uploadInFlightRef.current) return;
                  const nextOpen = !draftProjectMenuOpen;
                  setDraftProjectMenuOpen(nextOpen);
                  if (!nextOpen) {
                    setProjectSearchQuery("");
                  } else {
                    // The menu shows the cached answer; this only refreshes it.
                    void locations.query.refetch();
                  }
                }}
                onPickProject={(name) => {
                  if (uploadInFlightRef.current) return;
                  setDraftProjectName(name);
                  setDraftDeviceFolder(null);
                  setDraftProjectMenuOpen(false);
                  setProjectSearchQuery("");
                }}
                deviceFolder={draftDeviceFolder}
                onPickDeviceFolder={
                  openCodeCandidate(largeModelSelection)
                    ? undefined
                    : (folder) => {
                        if (uploadInFlightRef.current) return;
                        setDraftDeviceFolder(folder);
                        setDraftProjectName(DEFAULT_PROJECT_NAME);
                        setDraftProjectMenuOpen(false);
                        setProjectSearchQuery("");
                      }
                }
              />
            )}
            {projectCreator.connectDialog}
            {taskRunsAt ? (
              <TaskRunsAt
                model={taskRunsAt.model ?? runsOnModel(chatModelSelection?.value, autoModelName, t)}
                effort={taskRunsAt.effort}
                depth={taskRunsAt.depth ?? null}
              />
            ) : null}
            {showModelSelector && !taskRunsAt && (
              <ModelSelectorMenu
                open={modelMenuOpen}
                onOpenChange={setModelMenuOpen}
                value={chatModelSelection?.value ?? largeModelSelection}
                onChange={(next) =>
                  chatModelSelection
                    ? chatModelSelection.onChange(next)
                    : void updateLargeModelSelection(next)
                }
                disabled={uploadInFlight}
                signedIn={defaults?.signedIn ?? null}
                newChatModels={allowOpenCode ? defaults?.newChatModels : undefined}
                autoModelName={autoModelName}
              />
            )}
            {textOnly || taskRunsAt || !menuEffort ? null : (
              <ReasoningEffortMenu
                open={reasoningMenuOpen}
                onOpenChange={setReasoningMenuOpen}
                value={menuEffort}
                onChange={(next) => void updateReasoningEffort(next)}
                disabled={uploadInFlight || effortLocked}
              />
            )}
          </div>
          {voice.active ? (
            <div className="flex min-w-0 items-center [grid-area:tools]">
              {voice.state === "listening" ? (
                <VoiceInputWaveform level={voice.level} className="w-full" />
              ) : null}
            </div>
          ) : null}
          {/* Stop sits just left of Send. */}
          <div className="flex items-center gap-2 self-end [grid-area:send]">
            {/* No new dictation while a voice conversation runs in another chat: both would use
                the microphone. One already under way keeps its stop. */}
            {voice.available && (voice.active || (!callRunning && !uploadInFlight)) ? (
              <VoiceInputButton
                state={voice.state}
                // Send's place empties as a send clears the field, which can
                // bring voice input under the second tap of a double tap.
                onToggle={() => tapSlot("listen", voice.toggle)}
              />
            ) : null}
            {/* Hidden while voice input is on, so its square is never mistaken for voice input's. */}
            {isStreaming && onStop && !voice.active && (
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                onClick={() => tapSlot("stop", onStop)}
                className="touch-target"
                title={t("composer.stopGenerating")}
                aria-label={t("composer.stopGenerating")}
              >
                <span aria-hidden="true" className="inline-block size-2.5 bg-foreground" />
              </Button>
            )}
            {/* Send takes its place as the field fills: a double tap must not send. */}
            <PromptSuggestionButton
              text={suggested.text}
              onFill={() => tapSlot("suggestion", suggested.fill)}
            />
            {showCancelUpload ? (
              <Button
                variant="secondary"
                size="icon-sm"
                onClick={cancelUpload}
                title={cancelUploadLabel}
                aria-label={cancelUploadLabel}
                className="touch-target"
              >
                <X aria-hidden />
              </Button>
            ) : hasContent ? (
              // Send shows once there is something to send, as in ChatGPT and
              // Claude: an empty field leaves the row to the text.
              <Button
                size="icon-sm"
                // A press on Send must not take focus from the textarea: on a
                // phone that blur closes the soft keyboard after every turn.
                // Cancelling mousedown keeps focus in place. Some mobile
                // browsers still blur on the tap, so the click restores focus
                // while it is still a user gesture, which iOS requires for the
                // keyboard to stay up.
                onPointerDown={() => {
                  textareaFocusedAtPressRef.current =
                    document.activeElement === textareaRef.current;
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const textarea = textareaRef.current;
                  if (
                    textareaFocusedAtPressRef.current &&
                    textarea &&
                    document.activeElement !== textarea
                  ) {
                    textarea.focus({ preventScroll: true });
                  }
                  textareaFocusedAtPressRef.current = false;
                  tapSlot("send", () => void runSend());
                }}
                disabled={uploadInFlight || voice.active || uploadsTooLarge(pendingUploads)}
                title={sendActionLabel}
                aria-label={sendActionLabel}
                className="touch-target"
              >
                <ArrowUp aria-hidden />
              </Button>
            ) : null}
          </div>
        </div>
      </form>
    </>
  );
});

// Memoized: the chat around it renders for trace updates, a finished turn and
// the like, and none of that is the composer's. Chat holds its props stable.
export const ChatComposer = memo(ChatComposerImpl);
