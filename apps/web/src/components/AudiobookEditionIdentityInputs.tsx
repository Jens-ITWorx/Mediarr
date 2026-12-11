import type { AUDIOBOOK_IDENTITY_FIELDS } from "@mediarr/contracts";
import type {
  AudiobookIdentityDraft,
  AudiobookIdentityIntent,
} from "../lib/audiobook-edition-identity.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

export function AudiobookEditionIdentityInputs({
  value,
  onChange,
  disabled = false,
  intent,
  onIntentChange,
  locks,
}: {
  value: AudiobookIdentityDraft;
  onChange: (value: AudiobookIdentityDraft) => void;
  disabled?: boolean;
  intent?: AudiobookIdentityIntent;
  onIntentChange?: (intent: AudiobookIdentityIntent) => void;
  locks?: AudiobookIdentityIntent;
}) {
  const inactive = (field: (typeof AUDIOBOOK_IDENTITY_FIELDS)[number]) =>
    disabled || (!!intent && !intent[field]);
  const names = (narrators: string[]) => onChange({ ...value, narrators });
  const override = (field: (typeof AUDIOBOOK_IDENTITY_FIELDS)[number], label: string) =>
    intent &&
    onIntentChange && (
      <label className="flex min-h-11 items-center gap-2 font-medium">
        <input
          type="checkbox"
          checked={intent[field]}
          disabled={disabled}
          onChange={(e) => onIntentChange({ ...intent, [field]: e.currentTarget.checked })}
        />
        {label}
      </label>
    );
  const move = (index: number, direction: number) => {
    const next = [...value.narrators],
      to = index + direction;
    [next[index], next[to]] = [next[to]!, next[index]!];
    names(next);
  };
  return (
    <div className="grid min-w-0 gap-3">
      <fieldset className="min-w-0 border-b border-rule pb-3">
        <legend className="font-medium">{t("audiobookEditionIdentityInputs.narrators", { value: locks?.narrators ? t("audiobookEditionIdentityInputs.manualOverride") : "" })}
        </legend>
        {override("narrators", t("residual.override_narrators_787da9"))}
        <div className="grid min-w-0 gap-2">
          {value.narrators.map((name, index) => (
            <div key={index} className="flex min-w-0 flex-wrap items-center gap-1">
              <label className="grid min-w-0 flex-1 gap-1">{t("audiobookEditionIdentityInputs.narrator", { index: index + 1 })}
                <TextInput
                  value={name}
                  maxLength={4096}
                  autoComplete="off"
                  disabled={inactive("narrators")}
                  onChange={(e) =>
                    names(value.narrators.map((n, i) => (i === index ? e.currentTarget.value : n)))
                  }
                />
              </label>
              <div className="flex shrink-0 gap-1 self-end">
                <Button
                  variant="secondary"
                  className="h-11 w-11 p-0"
                  aria-label={t("audiobookEditionIdentityInputs.moveNarratorUp", { index: index + 1 })}
                  title={t("audiobookEditionIdentityInputs.moveNarratorUp2")}
                  disabled={inactive("narrators") || index === 0}
                  onClick={() => move(index, -1)}
                >
                  <UiIcon name="arrow_upward" />
                </Button>
                <Button
                  variant="secondary"
                  className="h-11 w-11 p-0"
                  aria-label={t("audiobookEditionIdentityInputs.moveNarratorDown", { index: index + 1 })}
                  title={t("audiobookEditionIdentityInputs.moveNarratorDown2")}
                  disabled={inactive("narrators") || index === value.narrators.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <UiIcon name="arrow_downward" />
                </Button>
                <Button
                  variant="secondary"
                  className="h-11 w-11 p-0"
                  aria-label={t("audiobookEditionIdentityInputs.removeNarrator", { index: index + 1 })}
                  title={t("audiobookEditionIdentityInputs.removeNarrator2")}
                  disabled={inactive("narrators")}
                  onClick={() => names(value.narrators.filter((_, i) => i !== index))}
                >
                  <UiIcon name="close" />
                </Button>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            variant="secondary"
            aria-label={t("audiobookEditionIdentityInputs.addNarrator")}
            title={t("audiobookEditionIdentityInputs.addNarrator")}
            disabled={inactive("narrators") || value.narrators.length >= 128}
            onClick={() => names([...value.narrators, ""])}
          >
            <UiIcon name="add" />
          </Button>
          <Button
            variant="secondary"
            disabled={inactive("narrators") || !value.narrators.length}
            onClick={() => names([])}
          >{t("audiobookEditionIdentityInputs.clearNarrators")}</Button>
        </div>
      </fieldset>
      <fieldset className="min-w-0 border-b border-rule pb-3">
        <legend className="font-medium">{t("audiobookEditionIdentityInputs.language", { value: locks?.language ? t("audiobookEditionIdentityInputs.manualOverride") : "" })}
        </legend>
        {override("language", t("residual.override_language_4634a2"))}
        <label className="grid min-w-0 gap-1">{t("audiobookEditionIdentityInputs.languageCode")}<TextInput
            value={value.language}
            maxLength={8192}
            autoComplete="off"
            disabled={inactive("language") || value.clearLanguage}
            onChange={(e) => onChange({ ...value, language: e.currentTarget.value })}
          />
        </label>
        <label className="flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={value.clearLanguage}
            disabled={inactive("language")}
            onChange={(e) => onChange({ ...value, clearLanguage: e.currentTarget.checked })}
          />{t("audiobookEditionIdentityInputs.unknownLanguage")}</label>
      </fieldset>
      <fieldset className="min-w-0">
        <legend className="font-medium">{t("audiobookEditionIdentityInputs.abridgement", { value: locks?.abridged ? t("audiobookEditionIdentityInputs.manualOverride") : "" })}
        </legend>
        {override("abridged", t("residual.override_abridgement_13ecd0"))}
        <label className="grid min-w-0 gap-1">{t("audiobookEditionIdentityInputs.abridgementState")}<SelectInput
            value={value.abridged}
            disabled={inactive("abridged")}
            onChange={(e) =>
              onChange({
                ...value,
                abridged: e.currentTarget.value as AudiobookIdentityDraft["abridged"],
              })
            }
          >
            <option value="unknown">{t("audiobookEditionIdentityInputs.unknown")}</option>
            <option value="unabridged">{t("audiobookEditionIdentityInputs.unabridged")}</option>
            <option value="abridged">{t("audiobookEditionIdentityInputs.abridged")}</option>
          </SelectInput>
        </label>
      </fieldset>
    </div>
  );
}
