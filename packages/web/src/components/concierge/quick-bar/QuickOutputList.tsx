import { useTranslation } from "react-i18next";
import { useChatOutputs, useTaskChatOutputs } from "@/components/chat/outputs/chat-outputs";
import {
  OutputIcon,
  outputTitle,
  outputTypeOf,
  whenLabel,
} from "@/components/chat/outputs/OutputsPanel";
import { quickOutputs } from "./quick-outputs";
import { QuickListNote, QuickListSkeleton } from "./QuickListParts";

/** A Concierge chat's few outputs worth a glance (`quickOutputs`), its task chats' included. */
export function QuickOutputList({
  chatId,
  onOpen,
}: {
  chatId: string;
  onOpen: (outputId: string) => void;
}) {
  const { t, i18n } = useTranslation("chat");
  const { data, isError } = useChatOutputs(chatId);
  useTaskChatOutputs(chatId, true);
  if (!data) {
    return isError ? (
      <QuickListNote>{t("outputs.loadFailed")}</QuickListNote>
    ) : (
      <QuickListSkeleton label={t("outputs.loading")} />
    );
  }
  const outputs = quickOutputs(data.outputs);
  if (outputs.length === 0) {
    const note = data.indexing
      ? "outputs.indexing"
      : data.outputs.length > 0
        ? "concierge.quickBar.otherOutputs"
        : "outputs.emptyTitle";
    return <QuickListNote>{t(note)}</QuickListNote>;
  }
  const now = new Date();
  return (
    <ul className="min-h-0 overflow-y-auto overscroll-contain p-1">
      {outputs.map((output) => {
        const type = outputTypeOf(output);
        const source = output.from
          ? t("outputs.from", { name: output.from.name })
          : t(`outputs.types.${type}`);
        return (
          <li key={output.id} data-quick-output>
            <button
              type="button"
              title={output.name}
              onClick={() => onOpen(output.id)}
              className="touch-row flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-8 px-2 py-1.5 text-left outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50"
            >
              <OutputIcon key={output.thumbnailUrl ?? output.id} output={output} type={type} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui text-foreground">
                  {outputTitle(output.name)}
                </span>
                <span className="block truncate text-aux text-muted-foreground">{source}</span>
              </span>
              <span className="shrink-0 text-aux tabular-nums text-muted-foreground">
                {whenLabel(new Date(output.at), now, i18n.language)}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
