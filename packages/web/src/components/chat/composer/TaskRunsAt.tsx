import { useTranslation } from "react-i18next";

export interface TaskRunsAtProps {
  /** The model the task's next turn runs, as the model menu names it. */
  model: string;
  /** The effort it runs at, as the effort menu names it. */
  effort: string;
}

/**
 * What a task chat's turns run on, in place of the model and effort menus:
 * the task's depth decides both, so they show as a plain label, not a menu.
 * docs/domains/agents.md#task-depth
 */
export function TaskRunsAt({ model, effort }: TaskRunsAtProps) {
  const { t } = useTranslation("chat");
  const hint = t("composer.taskRunsAtHint");
  return (
    <span
      data-task-runs-at
      title={hint}
      aria-label={`${model} · ${effort}. ${hint}`}
      className="inline-flex min-w-0 shrink items-center gap-1 truncate px-2 text-ui text-muted-foreground"
    >
      {model}
      <span aria-hidden="true">·</span>
      {effort}
    </span>
  );
}
