import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowUp,
  Cpu,
  Folder,
  FolderOpen,
  Laptop,
  MoreHorizontal,
  Paperclip,
  Plus,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  ChatComposerHandle,
  ChatComposerSendControls,
  ChatComposerSnapshot,
} from "@/components/chat/ChatComposer";
import { ProjectSelector } from "@/components/project-selector";
import { useChatLocations } from "@/hooks/use-chat-locations";
import { useProjectCreator } from "@/hooks/use-project-creator";
import { useSettings } from "@/hooks/use-settings";
import { useSignedInProviders } from "@/hooks/use-default-provider";
import { useCoarsePointer } from "@/hooks/use-coarse-pointer";
import {
  COMMON_LARGE_MODEL_IDS,
  DEFAULT_LARGE_MODEL_SELECTION,
  DEFAULT_PROJECT_NAME,
  DEFAULT_REASONING_EFFORT,
  LARGE_MODEL_OPTIONS,
  runnableLargeModelOptions,
} from "@/lib/chat-constants";
import { modelOptionLabel } from "@/lib/model-options";
import { isReasoningEffort } from "@/lib/chat-helpers";
import { extractFilesFromClipboard } from "@/lib/clipboard-files";
import { isImeCompositionEvent, shouldSubmitOnEnter } from "@rome-os/ui/keyboard-submit";
import { randomUUID } from "@/lib/random-uuid";
import type { ChatErrorNotice, PendingUpload } from "@/lib/chat-types";
import { appendFolderLine, deviceFolderLabel, type FolderSelection } from "@/lib/device-folder";
import { NEW_TOPIC_DRAFT } from "@/lib/chat-draft-storage";
import { cn } from "@/lib/utils";
import { ErrorEventView } from "../entries/ErrorEventView";
import { ReplyBar } from "../reply/ReplyBar";
import { commentFormField, useReplyDraft } from "../reply/reply-draft";
import { ComposerChip } from "./ComposerChip";
import { PendingUploadsList } from "./PendingUploadsList";
import { usePendingAttachments } from "./use-pending-attachments";
import { useFittedPlaceholder } from "./use-fitted-placeholder";
import { useSlashSkill } from "./use-slash-skill";
import { SkillCommandChip, type SkillSelection } from "./SkillCommandChip";
import { SlashSkillMenu } from "./SlashSkillMenu";
import { useChatDraft, useSaveDraftField } from "./use-chat-draft";
import { useSlotTap } from "./use-slot-tap";
import { useVoiceConversation } from "./use-voice-conversation";
import type { ConversationStopReason } from "@/lib/voice-conversation/conversation";
import { spokenInsertion, useVoiceInput } from "./use-voice-input";
import { VoiceInputButton, VoiceInputNotice, VoiceInputWaveform } from "./VoiceInputControl";
import { VoiceInputSpokenText } from "./VoiceInputSpokenText";
import {
  VoiceConversationButton,
  VoiceConversationCapsule,
  VoiceConversationEnd,
  VoiceConversationMute,
  VoiceConversationText,
} from "./VoiceConversationControl";
import type { DraftComment, ReplyTarget } from "../reply/reply-draft";

const TEXTAREA_MAX_HEIGHT = 240;

function clampTextareaHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT) + "px";
  el.style.overflowY = el.scrollHeight > TEXTAREA_MAX_HEIGHT ? "auto" : "hidden";
}

export interface ConciergeComposerProps {
  /** The box look; the floating mount adds its blur and translucency. */
  boxClassName?: string;
  /** Whether a turn is running. Sending still works: the next message interrupts. */
  isStreaming?: boolean;
  onStop?: () => void;
  streamError?: string | ChatErrorNotice | null;
  /** An open topic chat's own name, which the placeholder says it is a message "in". Unset in the main chat. */
  chatName?: string | null;
  /** Replaces the default or topic placeholder while a chain is in focus. */
  placeholder?: string;
  /** The chat whose draft the field keeps. A topic chat not started yet, one with `startChat`, keeps its draft as the new topic's. */
  chatId?: string | null;
  /** What a voice conversation has heard of the guardian and not sent yet, empty once sent. */
  onVoiceHeard?: (text: string) => void;
  /** A voice conversation sent the guardian's turn as the message `inputId`. */
  onVoiceTurn?: (text: string, inputId: string) => void;
  /** A voice conversation ended on its own, for `reason`. */
  onVoiceStopped?: (reason: ConversationStopReason) => void;
  /** The guardian starts a voice conversation. */
  onVoiceStart?: () => void;
  /** Creates the chat a draft's voice conversation talks in, and answers its id. */
  startChat?: () => Promise<string>;
  /** The chat's own model pick. Unset hides the model row. */
  modelSelection?: { value: string; onChange: (next: string) => void };
  onSend: (
    snapshot: ChatComposerSnapshot,
    controls: ChatComposerSendControls,
  ) => void | Promise<void>;
}

/**
 * The Concierge chat's composer: one line of text between a `+` and Send,
 * which shows once there is something to send. While the field is empty its
 * place starts a voice conversation.
 * The `+` menu holds file upload and a model submenu, the only two things a
 * texting conversation changes. It sends what `ChatComposer` sends, so the
 * chat posts its turns the same way.
 */
export const ConciergeComposer = forwardRef<ChatComposerHandle, ConciergeComposerProps>(
  function ConciergeComposer(
    {
      boxClassName,
      isStreaming = false,
      onStop,
      streamError,
      chatName,
      placeholder,
      chatId,
      onVoiceHeard,
      onVoiceTurn,
      onVoiceStopped,
      onVoiceStart,
      startChat,
      modelSelection,
      onSend,
    },
    ref,
  ) {
    const { t } = useTranslation("chat");
    const replyDraft = useReplyDraft();
    const { data: settings } = useSettings();
    const coarsePointer = useCoarsePointer();
    // Sent as in every other chat; the server runs a Concierge chat at its own effort.
    const reasoningEffort = isReasoningEffort(settings?.webchatReasoningEffort)
      ? settings.webchatReasoningEffort
      : DEFAULT_REASONING_EFFORT;

    const draft = useChatDraft(chatId ?? (startChat ? NEW_TOPIC_DRAFT : null));
    const { text: inputText, setText: setInputText, sendEnded, save: saveDraft } = draft;
    const [draftSkill, setDraftSkill] = useState<SkillSelection | null>(
      () => draft.saved?.skill ?? null,
    );
    const {
      uploads: pendingUploads,
      set: setPendingUploads,
      removeSent: removeSentUploads,
      inFlight: uploadInFlight,
      inFlightRef: uploadInFlightRef,
      progress: uploadProgress,
      add: addPendingFiles,
      remove: removePendingUpload,
      cancel: cancelUpload,
      track: trackUpload,
    } = usePendingAttachments(draft.saved?.uploads);
    // One folder for the next message only; it goes out as a line of text.
    const [folder, setFolder] = useState<FolderSelection | null>(() => draft.saved?.folder ?? null);
    useSaveDraftField(saveDraft, "uploads", pendingUploads);
    useSaveDraftField(saveDraft, "skill", draftSkill);
    useSaveDraftField(saveDraft, "folder", folder);
    const [folderPickerOpen, setFolderPickerOpen] = useState(false);
    const [folderSearch, setFolderSearch] = useState("");
    // Set by the menu item, read once the menu has closed and returned focus.
    const openPickerAfterCloseRef = useRef(false);
    const locations = useChatLocations(folderPickerOpen);
    const projectCreator = useProjectCreator({
      menuOpen: folderPickerOpen,
      onCreated: (project) => {
        setFolder({ kind: "project", name: project.name, path: project.path });
        setFolderPickerOpen(false);
        setFolderSearch("");
      },
    });
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    // An open topic chat's own name, shortened to fit the box's one line.
    const namedPlaceholder = useFittedPlaceholder(textareaRef, chatName, (name) =>
      t("concierge.placeholderIn", { name }),
    );
    const fileInputRef = useRef<HTMLInputElement>(null);
    const textareaFocusedAtPressRef = useRef(false);
    const skillPicker = useSlashSkill({
      inputText,
      setInputText,
      setDraftSkill,
      textareaRef,
      uploadInFlightRef,
    });
    // The last failed send, so a retry of the same input reuses its inputId.
    const failedSendRef = useRef<{
      inputId: string;
      text: string;
      uploads: PendingUpload[];
      folder: FolderSelection | null;
      skill: SkillSelection | null;
      /** The comments it carried, as they are sent. */
      comments: string;
    } | null>(null);

    const voice = useVoiceInput({
      textareaRef,
      value: inputText,
      setValue: setInputText,
      notice: draft.notice,
      setNotice: draft.setNotice,
      keepDraft: draft.keep,
      onSend: () => void runSendRef.current(),
    });
    const runSendRef = useRef<() => Promise<void>>(async () => {});
    // A voice conversation with the Concierge, in this chat. Its capsule sits
    // above the box, and its mute and end take the place of send.
    const conversation = useVoiceConversation({
      chatId,
      onTurn: onVoiceTurn,
      onStopped: onVoiceStopped,
      startChat,
      // Words the conversation ended before sending wait in the field, for the
      // guardian to send or not. They are saved as the draft at once, as the
      // field may be going away with the chat.
      onUnsent: (text) => {
        const next = inputText + spokenInsertion(inputText, text);
        draft.keep(next);
        setInputText(next);
      },
    });
    // The guardian's words not sent yet, for the chat to show as they grow.
    // Hidden while Rome's sentence shows: what is heard then may be its own voice.
    const voiceHeard = conversation.active && !conversation.caption ? conversation.heard : "";
    // A composer going away, as when the chat is archived, takes the words with it.
    useEffect(() => {
      onVoiceHeard?.(voiceHeard);
      return () => onVoiceHeard?.("");
    }, [voiceHeard, onVoiceHeard]);
    const voiceActiveRef = useRef(false);
    voiceActiveRef.current = voice.active;

    // Programmatic clears fire no `input` event, so resize on every change.
    useLayoutEffect(() => {
      if (textareaRef.current) clampTextareaHeight(textareaRef.current);
    }, [inputText]);

    const invokeOnSend = useCallback(
      (snapshot: ChatComposerSnapshot) =>
        trackUpload(snapshot.uploads, (controls) => onSend(snapshot, controls)),
      [onSend, trackUpload],
    );

    const snapshotOf = useCallback(
      (
        text: string,
        uploads: PendingUpload[],
        inputId?: string,
        replyTo?: ReplyTarget,
        pickedFolder: FolderSelection | null = null,
        skillName?: string,
        comments?: DraftComment[],
      ): ChatComposerSnapshot => ({
        text: appendFolderLine(text, pickedFolder),
        uploads,
        reasoningEffort,
        // A session keeps its project; the field is only read for a draft.
        projectPath: DEFAULT_PROJECT_NAME,
        inputId,
        replyTo,
        skillName,
        comments,
      }),
      [reasoningEffort],
    );

    const runSend = useCallback(async () => {
      if (uploadInFlightRef.current || voice.active) return;
      const text = inputText.trim();
      const rawText = inputText;
      const uploads = pendingUploads;
      const pickedFolder = folder;
      const skill = draftSkill;
      const comments = replyDraft?.comments ?? [];
      if (!text && uploads.length === 0 && !pickedFolder && !skill && comments.length === 0) return;
      const failed = failedSendRef.current;
      // An edited comment is a new message, so it takes a new input id.
      const sentComments = commentFormField(comments);
      const inputId =
        failed &&
        failed.text === text &&
        failed.uploads === uploads &&
        failed.folder === pickedFolder &&
        failed.skill === skill &&
        failed.comments === sentComments
          ? failed.inputId
          : randomUUID();
      // Text alone clears at once and comes back on failure. Attachments keep
      // the text on screen until the server accepts the upload.
      voice.dismissNotice();
      conversation.dismissStopped();
      const clearsOptimistically = uploads.length === 0;
      const replyTo = replyDraft?.target ?? undefined;
      // The draft's change count once this send cleared it: a failed send
      // puts its reply back only if the guardian changed nothing since.
      let clearedAt: number | undefined;
      if (clearsOptimistically) {
        setInputText("");
        setPendingUploads([]);
        setFolder(null);
        setDraftSkill(null);
        clearedAt = replyDraft?.clear();
      }
      try {
        await invokeOnSend(
          snapshotOf(text, uploads, inputId, replyTo, pickedFolder, skill?.name, comments),
        );
        failedSendRef.current = null;
        if (!clearsOptimistically) {
          // A comment or reply picked while the upload ran was not sent, so it stays.
          replyDraft?.clearSent?.(replyTo, comments);
          removeSentUploads(uploads);
          setInputText((current) => (current === rawText ? "" : current));
          sendEnded(
            { text: rawText, uploads, skill, folder: pickedFolder, reply: replyTo, comments },
            true,
          );
          setFolder((current) => (current === pickedFolder ? null : current));
          setDraftSkill((current) => (current === skill ? null : current));
        }
      } catch {
        failedSendRef.current = {
          inputId,
          text,
          uploads,
          folder: pickedFolder,
          skill,
          comments: sentComments,
        };
        if (clearsOptimistically) {
          // Text typed or dictated while the send was pending is newer than
          // what failed. Dictated words are not in the field until listening ends.
          setInputText((current) => (current === "" && !voiceActiveRef.current ? text : current));
          sendEnded({ text, skill, folder: pickedFolder, reply: replyTo, comments }, false);
          setPendingUploads(uploads);
          setFolder(pickedFolder);
          setDraftSkill(skill);
          if (replyTo || comments.length > 0) replyDraft?.restore(replyTo, clearedAt, comments);
        }
      }
    }, [
      sendEnded,
      inputText,
      pendingUploads,
      setPendingUploads,
      removeSentUploads,
      folder,
      draftSkill,
      invokeOnSend,
      snapshotOf,
      replyDraft,
      voice.active,
      conversation.dismissStopped,
    ]);
    runSendRef.current = runSend;

    useImperativeHandle(
      ref,
      () => ({
        focus: () => textareaRef.current?.focus(),
        insertText: (text, options) => {
          // The field is the dictation's while it listens.
          if (uploadInFlightRef.current || voiceActiveRef.current) return;
          setInputText(text);
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            if (options?.focus !== false) el.focus();
            el.setSelectionRange(text.length, text.length);
          });
        },
        setSkillSelection: (skill) => {
          if (uploadInFlightRef.current) return;
          setDraftSkill(skill);
          skillPicker.close();
        },
        addFiles: addPendingFiles,
        submit: (text, options) => {
          const trimmed = text.trim();
          const skillName = options?.skillName ?? draftSkill?.name;
          if (uploadInFlightRef.current || (!trimmed && pendingUploads.length === 0 && !skillName))
            return;
          const uploads = pendingUploads;
          void invokeOnSend(snapshotOf(trimmed, uploads, undefined, undefined, null, skillName))
            .then(() => removeSentUploads(uploads))
            .catch(() => {
              // The chat shows the error; the inputs stay for a retry.
            });
        },
        getMetadataSnapshot: () => ({ reasoningEffort }),
        // A hidden composer hides the conversation's controls too, so it ends.
        stopVoiceInput: () => {
          voice.stop();
          conversation.end();
        },
      }),
      [
        voice.stop,
        conversation.end,
        addPendingFiles,
        removeSentUploads,
        pendingUploads,
        invokeOnSend,
        snapshotOf,
        reasoningEffort,
        draftSkill,
        skillPicker.close,
      ],
    );

    const empty =
      !inputText.trim() &&
      pendingUploads.length === 0 &&
      !folder &&
      !draftSkill &&
      !replyDraft?.comments?.length;
    // Send's place, at the row's end, holds one control at a time, as in
    // ChatGPT and Claude: Send once there is something to send; otherwise Stop
    // while a turn runs, or else the voice conversation; during a
    // conversation, its end. The field is wider for having no Send while empty.
    const offersConversation = conversation.available && !voice.active && !(isStreaming && onStop);
    const tapSlot = useSlotTap();
    const sendLabel = isStreaming ? t("composer.sendWhileRunningTitle") : t("composer.sendTitle");
    const showModel = !!modelSelection;
    const [showAllModels, setShowAllModels] = useState(false);
    // Like the model picker in other chats: the common models and the chat's
    // own pick first, every model after "show all".
    // Only models a signed-in provider can run, plus the chat's own pick.
    const signedInProviders = useSignedInProviders();
    const modelOptions = (value: string) => runnableLargeModelOptions(signedInProviders, value);
    const modelRows = (value: string) => {
      return showAllModels
        ? modelOptions(value)
        : modelOptions(value).filter(
            (option) => COMMON_LARGE_MODEL_IDS.includes(option.id) || option.id === value,
          );
    };
    const modelLabel = (id: string) => {
      const option = LARGE_MODEL_OPTIONS.find((option) => option.id === id);
      return option ? modelOptionLabel(option, t("modelSelector.options.auto")) : id;
    };

    return (
      <>
        {streamError && (
          <ErrorEventView
            presentation="status"
            className="mb-2"
            error={typeof streamError === "string" ? streamError : streamError.message}
            code={typeof streamError === "string" ? undefined : streamError.code}
            provider={typeof streamError === "string" ? undefined : streamError.provider}
            reason={typeof streamError === "string" ? undefined : streamError.reason}
          />
        )}
        {conversation.active ? (
          <>
            <VoiceConversationCapsule
              state={conversation.state}
              muted={conversation.muted}
              level={conversation.level}
            />
            {/* Rome's sentence while its audio plays here. The guardian's words grow in the chat. */}
            <VoiceConversationText text={conversation.caption} />
          </>
        ) : null}
        {conversation.asking || conversation.stopped ? (
          <p role="status" className="mb-2 text-center text-ui text-muted-foreground">
            {conversation.asking
              ? t("voiceConversation.asking")
              : t(`voiceConversation.stopped.${conversation.stopped}`)}
          </p>
        ) : null}
        <form
          data-chat-composer-box
          className={cn("relative z-10", boxClassName)}
          onSubmit={(event) => event.preventDefault()}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              addPendingFiles(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
          <ReplyBar />
          <VoiceInputNotice notice={voice.notice} asking={voice.asking} />
          {draftSkill && (
            <div className="mb-2 flex min-w-0">
              <SkillCommandChip
                skill={draftSkill}
                onRemove={uploadInFlight ? undefined : () => setDraftSkill(null)}
              />
            </div>
          )}
          <div className="flow-root empty:hidden">
            <PendingUploadsList
              uploads={pendingUploads}
              onRemove={removePendingUpload}
              disabled={uploadInFlight}
              uploadProgress={uploadInFlight ? uploadProgress : undefined}
            />
            {folder ? (
              <div className="mb-2">
                <ComposerChip
                  icon={
                    folder.kind === "device" ? (
                      <Laptop className="size-3.5" aria-hidden />
                    ) : (
                      <Folder className="size-3.5" aria-hidden />
                    )
                  }
                  title={folder.kind === "device" ? folder.folder.path : folder.path}
                  // Unlike a topic chat's working folders, it holds for the next message only.
                  prefix={t("concierge.folderThisMessage")}
                  removeLabel={t("concierge.removeFolder")}
                  onRemove={uploadInFlight ? undefined : () => setFolder(null)}
                >
                  {folder.kind === "device" ? deviceFolderLabel(folder.folder) : folder.name}
                </ComposerChip>
              </div>
            ) : null}
          </div>
          {/* While voice input is on, the field takes the whole first row and the
              controls wrap below it, beside the waveform. The field keeps its
              place in the tree, so focus and the words heard so far stay. */}
          <div
            className={cn(
              // A phone's controls each fill a 44px touch box, so their
              // gaps shrink to leave the text more of the row.
              "flex items-end gap-2 [@media(hover:none)]:gap-1",
              voice.active && "flex-wrap",
            )}
          >
            {/* The selector anchors to this box: the popover opens above the +. */}
            <div className="relative flex">
              <DropdownMenu
                onOpenChange={(open) => {
                  // Each open starts on the short model list.
                  if (!open) setShowAllModels(false);
                }}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={uploadInFlight}
                    aria-label={t("concierge.composerMenu")}
                    title={t("concierge.composerMenu")}
                    className="touch-target"
                  >
                    <Plus aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  className="w-44"
                  // The menu hands focus back to the +, which the popover would
                  // read as a click outside and close at once. Skip that return
                  // and open the selector instead.
                  onCloseAutoFocus={(event) => {
                    if (!openPickerAfterCloseRef.current) return;
                    openPickerAfterCloseRef.current = false;
                    event.preventDefault();
                    setFolderPickerOpen(true);
                  }}
                >
                  <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}>
                    <Paperclip aria-hidden />
                    {t("composer.uploadFiles")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      openPickerAfterCloseRef.current = true;
                    }}
                  >
                    <FolderOpen aria-hidden />
                    {t("concierge.chooseFolder")}
                  </DropdownMenuItem>
                  {showModel && modelSelection ? (
                    <DropdownMenuSub>
                      {/* The trigger's own chevron is its last svg; `ml-0` lets the
                        current model, not a split gap, take the free space. */}
                      <DropdownMenuSubTrigger className="[&>svg:last-child]:ml-0">
                        <Cpu aria-hidden />
                        {t("modelSelector.label")}
                        <span className="ml-auto truncate text-muted-foreground">
                          {modelLabel(modelSelection.value)}
                        </span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="max-h-80 w-48 overflow-y-auto">
                        <DropdownMenuRadioGroup
                          value={modelSelection.value}
                          onValueChange={modelSelection.onChange}
                        >
                          {modelRows(modelSelection.value).map((option) => (
                            <DropdownMenuRadioItem key={option.id} value={option.id}>
                              {option.id === DEFAULT_LARGE_MODEL_SELECTION
                                ? t("modelSelector.options.autoFollowsDefault")
                                : modelOptionLabel(option, t("modelSelector.options.auto"))}
                            </DropdownMenuRadioItem>
                          ))}
                        </DropdownMenuRadioGroup>
                        {showAllModels ? null : (
                          <DropdownMenuItem
                            className="text-muted-foreground"
                            // Expands the list in place instead of closing the menu.
                            onSelect={(event) => {
                              event.preventDefault();
                              setShowAllModels(true);
                            }}
                          >
                            <MoreHorizontal aria-hidden />
                            {t("modelSelector.showAll", {
                              count: modelOptions(modelSelection.value).length,
                            })}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
              <ProjectSelector
                hideTrigger
                t={t}
                projectCatalog={locations.query.data?.projects ?? null}
                projectsLoading={locations.query.isPending}
                projectsError={
                  projectCreator.error ??
                  (locations.query.error && !locations.query.data
                    ? t("project.errors.loadFailed")
                    : null)
                }
                {...projectCreator.selectorProps}
                devices={locations.query.data?.devices ?? null}
                draftProjectName={folder?.kind === "project" ? folder.name : DEFAULT_PROJECT_NAME}
                draftProjectLabel={folder?.kind === "project" ? folder.name : DEFAULT_PROJECT_NAME}
                defaultProjectName={DEFAULT_PROJECT_NAME}
                deviceFolder={folder?.kind === "device" ? folder.folder : null}
                menuOpen={folderPickerOpen}
                searchQuery={folderSearch}
                setSearchQuery={setFolderSearch}
                onToggleMenu={() => {
                  setFolderPickerOpen((open) => !open);
                  setFolderSearch("");
                }}
                onPickProject={(name) => {
                  const project = locations.query.data?.projects.projects.find(
                    (candidate) => candidate.name === name,
                  );
                  // The default project is "no project": it clears the pick.
                  // `path` is the project's absolute folder.
                  setFolder(
                    project && name !== DEFAULT_PROJECT_NAME
                      ? { kind: "project", name, path: project.path }
                      : null,
                  );
                  setFolderPickerOpen(false);
                  setFolderSearch("");
                }}
                onPickDeviceFolder={(picked) => {
                  setFolder({ kind: "device", folder: picked });
                  setFolderPickerOpen(false);
                  setFolderSearch("");
                }}
              />
              {projectCreator.connectDialog}
            </div>
            {/* At least as tall as the buttons beside it, with one line of text
                centered, so the text sits on their center line until it wraps.
                `--row-h` follows the buttons: `icon-sm`, raised to the touch
                floor where `touch-target` applies it. On its own row while
                voice input is on, the text starts where the + below draws:
                the + is centered in a `--row-h` wide button and its strokes
                begin about 4px left of that center. */}
            <div
              className={cn(
                "relative flex min-w-0 flex-1 items-center [--row-h:var(--control-h-sm)] [@media(hover:none)]:[--row-h:max(var(--control-h-sm),var(--rome-size-44,2.75rem))]",
                voice.active && "order-first basis-full pl-[calc(var(--row-h)/2-0.25rem)]",
              )}
              style={{ minHeight: "var(--row-h)" }}
            >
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
                  <textarea
                    ref={textareaRef}
                    value={inputText}
                    onChange={(event) => {
                      if (uploadInFlightRef.current) return;
                      voice.noticeEdited();
                      setInputText(event.target.value);
                      skillPicker.update(event.target.value, event.target.selectionEnd);
                    }}
                    onSelect={(event) => {
                      const el = event.currentTarget;
                      skillPicker.update(el.value, el.selectionEnd);
                    }}
                    onInput={(event) => clampTextareaHeight(event.currentTarget)}
                    onKeyDown={(event) => {
                      if (isImeCompositionEvent(event)) return;
                      if (skillPicker.handleKeyDown(event)) return;
                      if (event.key === "Escape" && replyDraft?.target) {
                        event.preventDefault();
                        replyDraft.dropReply();
                        return;
                      }
                      if (shouldSubmitOnEnter(event, { enterSends: !coarsePointer })) {
                        event.preventDefault();
                        // While listening, Enter ends voice input and sends what it heard.
                        if (voice.active) voice.stopAndSend();
                        else void runSend();
                      }
                    }}
                    onPaste={(event) => {
                      const files = extractFilesFromClipboard(event.clipboardData);
                      if (files.length === 0) return;
                      event.preventDefault();
                      addPendingFiles(files);
                    }}
                    placeholder={
                      placeholder ??
                      (pendingUploads.length > 0
                        ? t("composer.placeholderWithUploads")
                        : (namedPlaceholder ?? t("concierge.placeholder")))
                    }
                    rows={1}
                    className="block w-full resize-none border-0 bg-transparent text-composer text-foreground placeholder:truncate placeholder:text-subtle-foreground focus:outline-none"
                    style={{
                      minHeight: "1lh",
                      maxHeight: `${TEXTAREA_MAX_HEIGHT}px`,
                    }}
                    disabled={uploadInFlight}
                    readOnly={voice.active}
                  />
                }
              />
              <VoiceInputSpokenText textareaRef={textareaRef} preview={voice.preview} />
            </div>
            {voice.state === "listening" ? (
              <VoiceInputWaveform level={voice.level} className="flex-1 self-center" />
            ) : voice.active ? (
              <div aria-hidden className="flex-1" />
            ) : null}
            {voice.available && !conversation.active && (voice.active || !uploadInFlight) ? (
              <VoiceInputButton
                state={voice.state}
                // Send's place empties as a send clears the field, which can
                // bring voice input under the second tap of a double tap.
                onToggle={() => tapSlot("listen", voice.toggle)}
              />
            ) : null}
            {conversation.active ? (
              <>
                <VoiceConversationMute
                  muted={conversation.muted}
                  onToggle={conversation.toggleMute}
                />
                <VoiceConversationEnd onEnd={() => tapSlot("end", conversation.end)} />
              </>
            ) : null}
            {/* Hidden while voice input is on, so its square is never mistaken for voice input's. */}
            {isStreaming && onStop && !voice.active && !conversation.active && (
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                onClick={() => tapSlot("stop", onStop)}
                title={t("composer.stopGenerating")}
                aria-label={t("composer.stopGenerating")}
                className="touch-target"
              >
                <span aria-hidden="true" className="inline-block size-2.5 bg-foreground" />
              </Button>
            )}
            {conversation.active ? null : uploadInFlight ? (
              <Button
                variant="secondary"
                size="icon-sm"
                onClick={cancelUpload}
                title={t("composer.cancelUpload")}
                aria-label={t("composer.cancelUpload")}
                className="touch-target"
              >
                <X aria-hidden />
              </Button>
            ) : !empty ? (
              <Button
                size="icon-sm"
                // Keep focus in the textarea, so a phone keeps its keyboard up
                // (see ChatComposer's Send for the full story).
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
                disabled={voice.active}
                title={sendLabel}
                aria-label={sendLabel}
                className="touch-target"
              >
                <ArrowUp aria-hidden />
              </Button>
            ) : offersConversation ? (
              <VoiceConversationButton
                onStart={() =>
                  tapSlot("voice", () => {
                    onVoiceStart?.();
                    conversation.start();
                  })
                }
              />
            ) : null}
          </div>
        </form>
      </>
    );
  },
);
