import { type ComponentProps, type ReactNode, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Brain, Cpu, Files, Folder, ListChecks } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { ModelSelectorMenu } from "@/components/chat/composer/ModelSelectorMenu";
import { chatOutputsQuery } from "@/components/chat/outputs/chat-outputs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAutoModelName, useSignedInProviders } from "@/hooks/use-default-provider";
import { DEFAULT_LARGE_MODEL_SELECTION, LARGE_MODEL_OPTIONS } from "@/lib/chat-constants";
import { getProjectDisplayName } from "@/lib/chat-helpers";
import { deviceFolderName } from "@/lib/device-folder";
import { modelDisplayName } from "@/lib/model-display";
import { modelOptionLabel } from "@/lib/model-options";
import { cn } from "@/lib/utils";
import { ChatMemoryLayer } from "./ChatMemoryLayer";
import { LayerFooter } from "./QuickListParts";
import { QuickOutputList } from "./QuickOutputList";
import { QuickTaskList } from "./QuickTaskList";
import { useWorkingFolders } from "./use-working-folders";
import { WorkingFoldersLayer } from "./WorkingFoldersLayer";

export interface ConciergeQuickBarProps {
  chatId: string;
  /** The chat's model pick, or undefined while it cannot be changed. */
  model?: {
    value: string;
    onChange: (next: string) => void;
    autoModel?: string | null;
    /** The model the chat's next turn runs, which can differ from its pick, as on Rome credits. */
    nextModel?: string | null;
    /**
     * Where a chat kept off the default provider with no model of its own runs,
     * such as "On ChatGPT". It shows in place of `value`, which may name a
     * model stored for another provider.
     */
    keptOn?: string;
    /** Called as the picker opens, to read the chat's model again. */
    onOpen?: () => void;
  };
  /** Whether a task chat needs its owner. */
  tasksNeedYou?: boolean;
  /** Opens the whole task list. Absent leaves Tasks out, as in a chat on a connection. */
  onOpenTasks?: () => void;
  /** Opens a task chat beside this one. Absent where it opens as its page. */
  onOpenTask?: (taskChatId: string, name: string) => void;
  /** Opens the whole Outputs list, or one output in it. Absent leaves Outputs out. */
  onOpenOutputs?: (outputId?: string) => void;
}

const MODELS_SHOWN = 5;

type LayerKey = "folders" | "model" | "memory" | "tasks" | "outputs";

/**
 * The row under a Concierge chat's composer: its model and its working
 * folders at the start, its tasks, its outputs and its memory at the end. Each opens a
 * small layer in place, one at a time. On a narrow composer only the model
 * keeps its text, and a long model name is cut.
 * docs/domains/chats.md#quick-bar
 */
export function ConciergeQuickBar({
  chatId,
  model,
  tasksNeedYou = false,
  onOpenTasks,
  onOpenTask,
  onOpenOutputs,
}: ConciergeQuickBarProps) {
  const { t } = useTranslation("chat");
  // The one layer that is open. Another entry's press replaces it, even over
  // the folder picker, which stops the press from closing its own layer.
  const [openLayer, setOpenLayer] = useState<LayerKey | null>(null);
  const layer = (key: LayerKey) => ({
    open: openLayer === key,
    onOpenChange: (next: boolean) =>
      setOpenLayer((current) => (next ? key : current === key ? null : current)),
  });
  const tasks = t("concierge.menu.tasks");
  const outputs = t("concierge.menu.outputs");
  const memory = t("chatSettings.memory");
  // The chat reads its outputs only when something shows them. Reading them as
  // the entry is pointed at or focused lets the layer open on them.
  const queryClient = useQueryClient();
  const readOutputs = () => void queryClient.prefetchQuery(chatOutputsQuery(chatId));
  return (
    <div
      role="toolbar"
      aria-label={t("concierge.quickBar.label")}
      data-concierge-quick-bar
      className="@container pointer-events-auto mt-1"
    >
      <div className="flex min-w-0 items-center gap-1 px-1">
        {model ? <ModelChip {...layer("model")} model={model} /> : null}
        <FoldersEntry {...layer("folders")} chatId={chatId} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {onOpenTasks ? (
            <QuickLayer
              {...layer("tasks")}
              icon={
                <span className="relative flex">
                  <ListChecks aria-hidden />
                  {tasksNeedYou ? (
                    <span
                      aria-hidden
                      data-quick-tasks-dot
                      className="absolute -top-1 -right-1 size-2 rounded-full bg-warning ring-2 ring-chat-canvas"
                    />
                  ) : null}
                </span>
              }
              text={tasks}
              label={tasksNeedYou ? `${tasks}, ${t("concierge.menu.needsYouDot")}` : tasks}
              align="end"
              iconOnlyWhenNarrow
            >
              {(close) => (
                <>
                  <QuickTaskList
                    chatId={chatId}
                    onOpenTask={
                      onOpenTask
                        ? (id, taskName) => {
                            close();
                            onOpenTask(id, taskName);
                          }
                        : undefined
                    }
                    onNavigate={close}
                  />
                  <LayerFooter
                    onClick={() => {
                      close();
                      onOpenTasks();
                    }}
                  >
                    {t("concierge.quickBar.openTasks")}
                  </LayerFooter>
                </>
              )}
            </QuickLayer>
          ) : null}
          {onOpenOutputs ? (
            <QuickLayer
              {...layer("outputs")}
              icon={<Files aria-hidden />}
              text={outputs}
              label={outputs}
              onPointerEnter={readOutputs}
              onFocus={readOutputs}
              align="end"
              iconOnlyWhenNarrow
            >
              {(close) => (
                <>
                  <QuickOutputList
                    chatId={chatId}
                    onOpen={(id) => {
                      close();
                      onOpenOutputs(id);
                    }}
                  />
                  <LayerFooter
                    onClick={() => {
                      close();
                      onOpenOutputs();
                    }}
                  >
                    {t("concierge.quickBar.openOutputs")}
                  </LayerFooter>
                </>
              )}
            </QuickLayer>
          ) : null}
          <QuickLayer
            {...layer("memory")}
            icon={<Brain aria-hidden />}
            text={memory}
            label={memory}
            align="end"
            iconOnlyWhenNarrow
          >
            {(close) => <ChatMemoryLayer key={chatId} chatId={chatId} onLeave={close} />}
          </QuickLayer>
        </div>
      </div>
    </div>
  );
}

/** One entry of the bar. */
function QuickChip({
  icon,
  text,
  label,
  mark,
  iconOnlyWhenNarrow = false,
  className,
  ...props
}: {
  icon: ReactNode;
  /** Absent for an entry that is only its icon. */
  text?: ReactNode;
  label: string;
  /** Drawn after the text, and never cut with it. */
  mark?: ReactNode;
  iconOnlyWhenNarrow?: boolean;
} & Omit<ComponentProps<"button">, "children">) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        "touch-target inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-8 px-2 text-aux text-muted-foreground outline-none outline-1 outline-transparent transition-colors select-none hover:bg-surface-hover hover:text-foreground focus-visible:outline-solid focus-visible:outline-ring/50 data-[state=open]:bg-surface-hover data-[state=open]:text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {icon}
      {text ? (
        <span className={cn("min-w-0 truncate", iconOnlyWhenNarrow && "hidden @md:inline")}>
          {text}
        </span>
      ) : null}
      {mark}
    </button>
  );
}

/** An entry with its layer, which opens above it over the composer. */
function QuickLayer({
  open,
  onOpenChange,
  children,
  align,
  label,
  layerLabel = label,
  ...chip
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: (close: () => void) => ReactNode;
  align: "start" | "end";
  /** The layer's name, where the entry's own says more. */
  layerLabel?: string;
} & Omit<ComponentProps<typeof QuickChip>, "children">) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <QuickChip label={label} {...chip} />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align={align}
        sideOffset={8}
        collisionPadding={12}
        aria-label={layerLabel}
        data-quick-layer
        // Focus goes to the layer, not into its first field, so a phone's
        // keyboard stays down.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
        // Focus moved to another entry's layer stays there: brought back here,
        // it would close that one.
        onCloseAutoFocus={(event) => {
          if (document.querySelector("[data-concierge-quick-bar] [data-state=open]")) {
            event.preventDefault();
          }
        }}
        className="max-h-[min(32rem,var(--radix-popover-content-available-height))] w-88 max-w-[calc(100vw-1.5rem)] gap-0 has-data-wide-layer:w-112 overflow-hidden rounded-12 p-0 shadow-10"
      >
        {children(() => onOpenChange(false))}
      </PopoverContent>
    </Popover>
  );
}

const folderName = (folder: WorkingFolder) =>
  folder.kind === "project" ? getProjectDisplayName(folder.path) : deviceFolderName(folder.path);

/** The chat's working folders: the first one's name and how many more there are, or Add folder. */
function FoldersEntry({
  chatId,
  open,
  onOpenChange,
}: {
  chatId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const working = useWorkingFolders({ chatId, open });
  const names = working.folders?.map(folderName);
  const heading = t("chatSettings.folders");
  // Only the icon until the list is read, so it never offers Add folder on a guess.
  const none = names && (working.canEdit ? t("chatSettings.addFolder") : heading);
  return (
    <QuickLayer
      open={open}
      onOpenChange={onOpenChange}
      icon={<Folder aria-hidden />}
      text={names?.[0] ?? none}
      label={
        names?.length
          ? t("concierge.quickBar.foldersNow", { folders: names.join(", ") })
          : (none ?? heading)
      }
      layerLabel={heading}
      mark={
        names && names.length > 1 ? (
          <span className="hidden shrink-0 @md:inline">+{names.length - 1}</span>
        ) : null
      }
      align="start"
      iconOnlyWhenNarrow
      className="shrink-0 @md:max-w-48 @md:min-w-0 @md:shrink"
    >
      {() => <WorkingFoldersLayer {...working} />}
    </QuickLayer>
  );
}

function ModelChip({
  open,
  onOpenChange,
  model,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: NonNullable<ConciergeQuickBarProps["model"]>;
}) {
  const { t } = useTranslation("chat");
  const signedIn = useSignedInProviders();
  const autoModelName = useAutoModelName(model);
  const option = LARGE_MODEL_OPTIONS.find((candidate) => candidate.id === model.value);
  const auto = model.value === DEFAULT_LARGE_MODEL_SELECTION;
  // Kept on a provider with no model of its own, the chat runs none of the rows,
  // so none is checked, and Auto takes it back to the default as from any pick.
  const kept = model.keptOn;
  const offDefault = !auto || kept !== undefined;
  const picked = option ? modelOptionLabel(option, t("modelSelector.options.auto")) : model.value;
  // Where the model that runs is not the pick, the chip names it, and the pick where there
  // is room. On Auto it names the running model alone, and only its label says Auto.
  const next = auto ? autoModelName : model.nextModel && modelDisplayName(model.nextModel);
  const running = !kept && next && next !== picked ? next : null;
  return (
    <ModelSelectorMenu
      open={open}
      onOpenChange={(next) => {
        if (next) model.onOpen?.();
        onOpenChange(next);
      }}
      value={kept ? "" : model.value}
      onChange={model.onChange}
      disabled={false}
      signedIn={signedIn}
      autoModelName={autoModelName}
      searchable={false}
      rowsShown={MODELS_SHOWN}
      trigger={
        <QuickChip
          icon={<Cpu aria-hidden />}
          text={
            running ? (
              <>
                {auto ? null : <span className="hidden @md:inline">{picked} · </span>}
                {running}
              </>
            ) : (
              (kept ?? picked)
            )
          }
          label={t(
            offDefault ? "concierge.quickBar.modelNotDefault" : "concierge.quickBar.modelNow",
            { model: running ? `${picked} · ${running}` : (kept ?? picked) },
          )}
          mark={
            offDefault ? (
              <span
                aria-hidden
                data-quick-model-dot
                className="size-1 shrink-0 rounded-full bg-subtle-foreground"
              />
            ) : null
          }
          className="min-w-0"
        />
      }
    />
  );
}
