import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FormRow,
  FormRowControl,
  FormRowDescription,
  FormRowHeading,
  FormRowLabel,
} from "@rome-os/ui/layout-form";
import type { VoiceInputInfo } from "@rome/api-types/voice-input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  chooseMicrophone,
  chosenMicrophone,
  findMicrophone,
  listMicrophones,
  type MicrophoneOption,
  revealMicrophones,
} from "@/lib/voice-input/microphone-choice";
import { TextSkeleton } from "@/components/inline-skeleton";
import { useRememberedCount } from "@/hooks/use-remembered-count";

/** Why Rome Cloud cannot serve voice input right now. */
const PROBLEM_TEXT = {
  "rome-cloud-unreachable": "system.voiceInput.romeCloudUnreachable",
  "rome-cloud-not-configured": "system.voiceInput.romeCloudNotConfigured",
  "rome-cloud-signed-out": "system.voiceInput.romeCloudSignedOut",
} as const;
type Problem = keyof typeof PROBLEM_TEXT;
const PROBLEMS = Object.keys(PROBLEM_TEXT) as Problem[];

function problemOf(info: VoiceInputInfo): Problem {
  return info.placeUnknown ?? "rome-cloud-unreachable";
}

/**
 * Voice input's settings: which microphone it records from, and, while Rome
 * Cloud cannot serve it, why. Absent on an instance without voice input,
 * including an account Rome Cloud does not allow it for. Shows the answer the
 * Voice group read, so the row never asks again on its own: a second reader
 * mounting under a failed read would retry it, hide itself, and loop.
 */
export function VoiceInputRow({
  info,
  failed,
  checking = false,
}: {
  info?: VoiceInputInfo;
  failed: boolean;
  /** While it is not known whether voice is offered here, the row holds its place, disabled. */
  checking?: boolean;
}) {
  const { t } = useTranslation("settings");
  // Which problem the last visit showed, counted from 1, so its row wraps the same.
  const lastProblem = useRememberedCount(
    "voice-input-problem",
    info && (info.available && !info.place ? PROBLEMS.indexOf(problemOf(info)) + 1 : 0),
    0,
  );
  if (failed) {
    return (
      <FormRow>
        <FormRowHeading>
          <FormRowLabel>{t("system.voiceInput.title")}</FormRowLabel>
          <FormRowDescription role="alert">{t("system.voiceInput.loadFailed")}</FormRowDescription>
        </FormRowHeading>
      </FormRow>
    );
  }
  if (!checking && !info?.available) return null;
  const expected = checking ? PROBLEMS[lastProblem - 1] : undefined;
  const problem = info ? (info.place ? null : t(PROBLEM_TEXT[problemOf(info)])) : null;
  return (
    <>
      {expected && (
        <FormRow aria-hidden>
          <FormRowHeading>
            <FormRowLabel>{t("system.voiceInput.title")}</FormRowLabel>
            <FormRowDescription>
              <TextSkeleton>{t(PROBLEM_TEXT[expected])}</TextSkeleton>
            </FormRowDescription>
          </FormRowHeading>
        </FormRow>
      )}
      {!checking && problem && (
        <FormRow>
          <FormRowHeading>
            <FormRowLabel>{t("system.voiceInput.title")}</FormRowLabel>
            <FormRowDescription>{problem}</FormRowDescription>
          </FormRowHeading>
        </FormRow>
      )}
      <MicrophoneRow disabled={checking} />
    </>
  );
}

/** The value the select uses for the system default, which has no device id. */
const SYSTEM_DEFAULT = "system-default";

/**
 * Which microphone voice input records from, kept in this browser. The
 * browser names its microphones only once the microphone has been allowed,
 * so until then the row offers to ask.
 */
function MicrophoneRow({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation("settings");
  const uid = useId();
  // Undefined while loading; null while the browser hides the names.
  const [options, setOptions] = useState<MicrophoneOption[] | null | undefined>(undefined);
  const [chosen, setChosen] = useState(chosenMicrophone);
  const [refused, setRefused] = useState(false);
  const [listing, setListing] = useState(true);

  // A failed listing keeps the last list. Before any list, the select stays
  // disabled and shows no choice.
  const refresh = useCallback(() => {
    listMicrophones()
      .then(setOptions, () => {})
      .finally(() => setListing(false));
  }, []);

  useEffect(() => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setOptions([]);
      return;
    }
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [refresh]);

  const reveal = () => {
    revealMicrophones().then(
      () => {
        setRefused(false);
        refresh();
      },
      () => setRefused(true),
    );
  };

  // An unplugged microphone leaves the list, and the choice switches to the
  // system default, which voice input then records from. Only a list that
  // names some microphone counts: an empty one may be the browser not answering.
  const found = options ? findMicrophone(chosen, options) : null;
  const unplugged = chosen !== null && !!options?.length && found === null;
  // A choice found by name gets the device's new id, and one saved before
  // names were kept gets its name.
  const stale = found !== null && (found.id !== chosen?.id || found.label !== chosen.label);
  useEffect(() => {
    // A row that only holds its place changes no saved choice.
    if (disabled) return;
    if (unplugged) setChosen(chooseMicrophone(null));
    else if (stale && found) setChosen(chooseMicrophone(found));
  }, [disabled, unplugged, stale, found]);
  const description = refused
    ? t("system.voiceInput.microphone.refused")
    : t("system.voiceInput.microphone.description");

  return (
    <FormRow>
      <FormRowHeading>
        {/* The button names itself; only the select takes the row's label. */}
        <FormRowLabel htmlFor={options === null ? undefined : `${uid}-microphone`}>
          {t("system.voiceInput.microphone.title")}
        </FormRowLabel>
        <FormRowDescription aria-live="polite">{description}</FormRowDescription>
      </FormRowHeading>
      <FormRowControl>
        {options === null ? (
          <Button variant="outline" size="sm" disabled={disabled} onClick={reveal}>
            {t("system.voiceInput.microphone.show")}
          </Button>
        ) : (
          <Select
            value={options === undefined ? "" : (found?.id ?? SYSTEM_DEFAULT)}
            disabled={disabled || options === undefined}
            onValueChange={(value) =>
              setChosen(chooseMicrophone(options?.find((option) => option.id === value) ?? null))
            }
          >
            <SelectTrigger
              id={`${uid}-microphone`}
              aria-label={t("system.voiceInput.microphone.title")}
            >
              {/* As wide as the usual choice, so the words beside it wrap as they will. */}
              <SelectValue
                placeholder={
                  listing ? (
                    <TextSkeleton>{t("system.voiceInput.microphone.systemDefault")}</TextSkeleton>
                  ) : undefined
                }
              />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value={SYSTEM_DEFAULT}>
                {t("system.voiceInput.microphone.systemDefault")}
              </SelectItem>
              {options?.map((option) => (
                <SelectItem key={option.id} value={option.id}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormRowControl>
    </FormRow>
  );
}
