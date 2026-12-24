import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowLabel,
} from "@rome-os/ui/layout-form";
import {
  type VoiceTermsSetting,
  type VoiceTermsSettingUpdate,
  voiceTermsSettingSchema,
} from "@rome/api-types/voice-input";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { fetchJson } from "@/lib/fetch-json";
import { patchQueries } from "@/lib/query-client";

const TERMS_URL = "/api/voice-input/terms";
const termsKey = ["voice-input", "terms"];
/** Where the Memory page opens the list. */
const TERMS_FILE_ROUTE = "/memory/voice-terms.md";

/**
 * Whether voice input and voice conversations send the guardian's terms list,
 * memory/voice-terms.md, to the transcription provider: the file's `send`
 * line. Dream fills the list; Edit opens it in Memory, creating it first.
 */
export function VoiceTermsRow({
  ready = true,
}: {
  /** False while it is not known whether voice is offered here: nothing can be changed yet. */
  ready?: boolean;
}) {
  const { t } = useTranslation("settings");
  const id = useId();
  const navigate = useNavigate();
  const client = useQueryClient();
  const fallback = t("voice.terms.loadFailed");
  const query = useQuery({
    queryKey: termsKey,
    // Edit leaves Settings for the file, where `send` can change too, so read it again on return.
    refetchOnMount: "always",
    queryFn: async ({ signal }) =>
      voiceTermsSettingSchema.parse(await fetchJson<unknown>(TERMS_URL, { signal, fallback })),
  });
  const mutation = useMutation({
    mutationFn: async (next: VoiceTermsSettingUpdate) =>
      voiceTermsSettingSchema.parse(
        await fetchJson<unknown>(TERMS_URL, {
          method: "PUT",
          json: next,
          fallback: t("voice.terms.saveFailed"),
        }),
      ),
    // A read still on its way began before the save, so it would bring the old value back.
    onMutate: () => client.cancelQueries({ queryKey: termsKey }),
    // So does one that began while the save was on its way.
    onSuccess: (setting) => patchQueries<VoiceTermsSetting>(client, termsKey, () => setting),
  });

  const pending = mutation.isPending ? mutation.variables : undefined;
  const send = pending && "send" in pending ? pending.send : query.data?.send;
  // The file must exist before Memory can open it, so Edit creates it with the
  // list on. One another tab made meanwhile keeps its setting.
  const edit = () => {
    if (query.data?.exists) navigate(TERMS_FILE_ROUTE);
    else mutation.mutate({ create: true }, { onSuccess: () => navigate(TERMS_FILE_ROUTE) });
  };
  const error = mutation.error ?? query.error;

  return (
    <FormRow>
      <FormRowHeading>
        <FormRowLabel htmlFor={id}>{t("voice.terms.title")}</FormRowLabel>
        <FormRowDescription aria-live="polite" role={error ? "alert" : undefined}>
          {error ? error.message : t("voice.terms.description")}
        </FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        <Button
          variant="outline"
          size="sm"
          aria-label={t("voice.terms.editLabel")}
          disabled={!ready || !query.data || mutation.isPending}
          onClick={edit}
        >
          {t("voice.terms.edit")}
        </Button>
        <Switch
          id={id}
          aria-label={t("voice.terms.toggleLabel")}
          checked={send ?? false}
          disabled={!ready || !query.data || mutation.isPending}
          onCheckedChange={(next) => mutation.mutate({ send: next })}
        />
      </FormRowControl>
    </FormRow>
  );
}
