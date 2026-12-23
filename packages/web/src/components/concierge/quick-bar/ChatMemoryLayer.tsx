import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, Pencil } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import ChatMarkdown from "@/components/chat/ChatMarkdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { getChatSettings } from "@/lib/chat-api";
import { fetchJson } from "@/lib/fetch-json";
import { joinMemory, splitMemory } from "./memory-text";
import { QuickListNote, QuickListSkeleton } from "./QuickListParts";

interface Draft {
  path: string;
  title: string;
  /** The text as it was read when the edit began. */
  before: string;
  text: string;
}

/** What was typed and not saved, by chat: a layer closed by a stray press opens on it again. */
const drafts = new Map<string, Draft>();
/** The save still running for a chat, also after its layer closed. */
const saving = new Map<string, Promise<void>>();

/**
 * A Concierge chat's memory file in the quick bar's layer, edited in place.
 * Edit reads the file again, and Save stores what was typed over whatever the
 * file holds by then. docs/domains/chats.md#chat-memory
 */
export function ChatMemoryLayer({ chatId, onLeave }: { chatId: string; onLeave: () => void }) {
  const { t } = useTranslation("chat");
  const [read, setRead] = useState<ConciergeChatSettings | "failed" | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<"reading" | "saving" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const mounted = useRef(true);
  const editButton = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mounted.current = true;
    // A save begun before the layer closed decides whether its draft is left.
    Promise.resolve(saving.get(chatId))
      .then(() => {
        if (mounted.current) setDraft(drafts.get(chatId) ?? null);
        return getChatSettings(chatId);
      })
      .then(
        (settings) => {
          if (mounted.current) setRead(settings);
        },
        () => {
          if (mounted.current) setRead("failed");
        },
      );
    return () => {
      mounted.current = false;
    };
  }, [chatId]);

  // The editor's buttons are gone once it closes, so focus goes back to Edit.
  const editing = draft !== null;
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) editButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const edit = async () => {
    setBusy("reading");
    setError(null);
    setSaved(false);
    try {
      const settings = await getChatSettings(chatId);
      if (!mounted.current || !settings.memory) return;
      setRead(settings);
      const { title, text } = splitMemory(settings.memory.content);
      setDraft({
        path: settings.memory.path,
        title: settings.memory.content ? title : `# ${settings.name}`,
        before: text,
        text,
      });
    } catch {
      if (mounted.current) setError(t("concierge.quickBar.memoryLoadFailed"));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const type = (text: string) => {
    if (!draft) return;
    const next = { ...draft, text };
    if (text === draft.before) drafts.delete(chatId);
    else drafts.set(chatId, next);
    setDraft(next);
  };

  const cancel = () => {
    drafts.delete(chatId);
    setError(null);
    setDraft(null);
  };

  const canSave = draft !== null && draft.text !== draft.before && busy === null;
  const save = () => {
    if (!canSave) return;
    const content = joinMemory(draft);
    setBusy("saving");
    setError(null);
    const store = async () => {
      try {
        await fetchJson("/api/memory/file", {
          method: "PUT",
          // As the Memory page saves a file.
          json: { path: draft.path, content, commit: false },
          fallback: t("concierge.quickBar.memorySaveFailed"),
        });
        drafts.delete(chatId);
        if (!mounted.current) return;
        setRead((current) =>
          current && current !== "failed"
            ? { ...current, memory: { path: draft.path, content } }
            : current,
        );
        setDraft(null);
        setSaved(true);
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : String(failure);
        // The layer may be gone by the time the server answers.
        if (mounted.current) setError(message);
        else toast.error(message);
      } finally {
        saving.delete(chatId);
        if (mounted.current) setBusy(null);
      }
    };
    saving.set(chatId, store());
  };

  // Opens with the caret after what is there, to add to it. A long text stays
  // where it was read: both views scroll in one element, by its key.
  const startTyping = useCallback((field: HTMLTextAreaElement | null) => {
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);

  const problem = error ? (
    <p role="alert" className="shrink-0 px-3 pb-2 text-ui text-destructive-fg">
      {error}
    </p>
  ) : null;

  if (draft) {
    return (
      <Frame>
        <div key="scroller" className="min-h-20 overflow-y-auto overscroll-contain">
          <Textarea
            ref={startTyping}
            value={draft.text}
            readOnly={busy === "saving"}
            onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                save();
              }
            }}
            aria-label={t("chatSettings.memory")}
            placeholder={t("concierge.quickBar.memoryPlaceholder")}
            className="min-h-48 rounded-none border-0 bg-transparent px-3 py-3 focus-visible:outline-none dark:bg-transparent"
          />
        </div>
        {problem}
        <Foot>
          <Button variant="ghost" size="sm" disabled={busy === "saving"} onClick={cancel}>
            {t("concierge.quickBar.cancel")}
          </Button>
          <Button size="sm" disabled={!canSave} onClick={save}>
            {busy === "saving" ? t("concierge.quickBar.saving") : t("concierge.quickBar.save")}
          </Button>
        </Foot>
      </Frame>
    );
  }

  if (read === null) {
    return (
      <Frame>
        <QuickListSkeleton label={t("chatSettings.memory")} />
      </Frame>
    );
  }
  if (read === "failed" || !read.memory) {
    return (
      <Frame>
        <QuickListNote>{t("concierge.quickBar.memoryLoadFailed")}</QuickListNote>
      </Frame>
    );
  }

  const canEdit = read.canEdit !== false;
  const { text } = splitMemory(read.memory.content);
  const savedNote = (
    <span role="status" className="flex shrink-0 items-center gap-1 text-aux text-muted-foreground">
      {saved ? (
        <>
          <Check className="size-3.5" aria-hidden />
          {t("concierge.quickBar.saved")}
        </>
      ) : null}
    </span>
  );

  if (!text) {
    return (
      <Frame>
        <div className="flex flex-col items-start gap-3 px-3 py-4">
          <p className="text-ui text-muted-foreground">{t("concierge.quickBar.memoryEmpty")}</p>
          {canEdit ? (
            <div className="flex items-center gap-3">
              <Button
                ref={editButton}
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={edit}
              >
                <Pencil data-icon="inline-start" aria-hidden />
                {t("concierge.quickBar.writeMemory")}
              </Button>
              {savedNote}
            </div>
          ) : null}
        </div>
        {problem}
      </Frame>
    );
  }
  return (
    <Frame>
      <div
        key="scroller"
        // The keyboard scrolls it.
        tabIndex={0}
        role="region"
        aria-label={t("chatSettings.memory")}
        className="min-h-0 overflow-y-auto overscroll-contain px-3 py-3 outline-none"
        data-chat-memory
      >
        <ChatMarkdown compact complete preserveSoftBreaks className="text-foreground">
          {text}
        </ChatMarkdown>
      </div>
      {problem}
      <Foot>
        <Link
          to={`/${read.memory.path}`}
          onClick={onLeave}
          className="touch-target mr-auto inline-flex shrink-0 items-center gap-1 rounded-4 text-aux text-muted-foreground outline-none outline-1 outline-offset-2 outline-transparent transition-colors hover:text-foreground focus-visible:outline-solid focus-visible:outline-ring/50"
        >
          {t("concierge.quickBar.openMemory")}
          <ArrowUpRight aria-hidden className="size-3.5" />
        </Link>
        {savedNote}
        {canEdit ? (
          <Button
            ref={editButton}
            size="sm"
            variant="outline"
            disabled={busy !== null}
            onClick={edit}
          >
            <Pencil data-icon="inline-start" aria-hidden />
            {t("concierge.quickBar.editMemory")}
          </Button>
        ) : null}
      </Foot>
    </Frame>
  );
}

/** One width for every state, so the layer does not jump as an edit begins. */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div data-wide-layer className="flex min-h-0 flex-col">
      {children}
    </div>
  );
}

function Foot({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle p-2 pl-3 whitespace-nowrap">
      {children}
    </div>
  );
}
