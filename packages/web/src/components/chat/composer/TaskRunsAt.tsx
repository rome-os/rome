import { useTranslation } from "react-i18next";

export interface TaskRunsAtProps {
  /** The model the task's next turn runs, as the model menu names it. */
  model: string;
  /** The effort it runs at, as the provider is asked for it, such as `medium`. */
  effort?: string;
  /** The task's depth, `quick`, `standard` or `deep`, when its model and effort tell it. */
  depth: string | null;
}

/**
 * What a task chat's turns run on, in place of the model and effort menus:
 * the task's depth decides both, so they show as a plain label, not a menu.
 * docs/domains/agents.md#task-depth
 */
export function TaskRunsAt({ model, effort, depth }: TaskRunsAtProps) {
  const { t } = useTranslation("chat");
  const hint =
    depth === "quick" || depth === "standard" || depth === "deep"
      ? t("composer.taskRunsAtDepthHint", { depth: t(`composer.taskDepth.${depth}`) })
      : t("composer.taskRunsAtHint");
  return (
    <span
      data-task-runs-at
      title={effort ? hint : undefined}
      aria-label={effort ? `${model} · ${effort}. ${hint}` : model}
      className="inline-flex min-w-0 shrink items-center gap-1 truncate px-2 text-ui text-muted-foreground"
    >
      {model}
      {effort ? <span aria-hidden="true">·</span> : null}
      {effort}
    </span>
  );
}
