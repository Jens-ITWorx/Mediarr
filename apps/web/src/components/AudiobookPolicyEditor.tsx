import type { AudiobookQualityPolicy } from "@mediarr/contracts";
import { AUDIO_CODEC_NAMES, audioCodecQualityTier } from "@mediarr/contracts";
import { SelectInput, TextInput, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";

export function AudiobookPolicyEditor({
  value,
  invalid,
  disabled,
  onChange,
}: {
  value: AudiobookQualityPolicy | null;
  invalid: boolean;
  disabled: boolean;
  onChange: (value: AudiobookQualityPolicy | null) => void;
}) {
  return (
    <fieldset disabled={disabled} className="mt-4 min-w-0 border-t border-rule pt-4">
      <legend className="text-meta font-medium">
        {t("audiobookPolicyEditor.audiobookAudioPolicy")}
      </legend>
      {invalid && (
        <p role="alert" className="mb-2 text-danger">
          {t("audiobookPolicyEditor.storedAudioPolicyIsInvalid")}
        </p>
      )}
      <Toggle
        id="audiobook-audio-policy"
        label={t("audiobookPolicyEditor.audioPolicy")}
        checked={value !== null}
        onChange={(enabled) =>
          onChange(enabled ? { version: 1, target: { version: 1, tier: "lossy" } } : null)
        }
      />
      {value && (
        <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
          <label className="min-w-0 text-meta">
            {t("audiobookPolicyEditor.audioTarget")}
            <SelectInput
              aria-label={t("audiobookPolicyEditor.audiobookAudioTarget")}
              value={value.target.tier}
              onChange={(event) =>
                onChange({
                  ...value,
                  target: { version: 1, tier: event.target.value as "lossy" | "lossless" },
                })
              }
            >
              <option value="lossy">{t("audiobookPolicyEditor.lossy")}</option>
              <option value="lossless">{t("audiobookPolicyEditor.lossless")}</option>
            </SelectInput>
          </label>
          <label className="min-w-0 text-meta">
            {t("audiobookPolicyEditor.codec")}
            <SelectInput
              aria-label={t("audiobookPolicyEditor.audiobookCodec")}
              value={value.target.codec ?? ""}
              onChange={(event) =>
                onChange({
                  ...value,
                  target: {
                    version: 1,
                    tier: value.target.tier,
                    ...(event.target.value
                      ? {
                          codec: event.target.value as NonNullable<
                            AudiobookQualityPolicy["target"]["codec"]
                          >,
                        }
                      : {}),
                  },
                })
              }
            >
              <option value="">{t("audiobookPolicyEditor.anyCodecInTarget")}</option>
              {AUDIO_CODEC_NAMES.filter(
                (codec) =>
                  audioCodecQualityTier(codec) === value.target.tier &&
                  (value.container !== "m4b" || codec === "aac" || codec === "alac")
              ).map((codec) => (
                <option key={codec} value={codec}>
                  {codec.toUpperCase()}
                </option>
              ))}
            </SelectInput>
          </label>
          <label className="min-w-0 text-meta">
            {t("audiobookPolicyEditor.container")}
            <SelectInput
              aria-label={t("audiobookPolicyEditor.container")}
              value={value.container ?? ""}
              onChange={(event) => {
                const { container: _old, ...rest } = value;
                void _old;
                onChange(event.target.value === "m4b" ? { ...rest, container: "m4b" } : rest);
              }}
            >
              <option value="">{t("audiobookPolicyEditor.anyContainer")}</option>
              <option
                value="m4b"
                disabled={
                  value.target.codec !== undefined &&
                  value.target.codec !== "aac" &&
                  value.target.codec !== "alac"
                }
              >
                {t("audiobookPolicyEditor.m4bContainer")}
              </option>
            </SelectInput>
          </label>
          {value.container === "m4b" && (
            <p className="text-meta text-ink-3 sm:col-span-2">
              {t("audiobookPolicyEditor.m4bHint")}
            </p>
          )}
          {(["min", "max"] as const).map((bound) => (
            <label key={bound} className="min-w-0 text-meta">
              {bound === "min"
                ? t("audiobookPolicyEditor.minimumBytes")
                : t("audiobookPolicyEditor.maximumBytes")}
              <TextInput
                aria-label={t("audiobookPolicyEditor.audiobookBytes", { bound })}
                type="number"
                min={bound === "min" ? 0 : 1}
                max={Number.MAX_SAFE_INTEGER}
                step={1}
                value={value.sizeBytes?.[bound] ?? ""}
                onChange={(event) => {
                  const sizeBytes = {
                    ...value.sizeBytes,
                    [bound]: event.target.value === "" ? undefined : Number(event.target.value),
                  };
                  onChange({
                    ...value,
                    sizeBytes:
                      sizeBytes.min === undefined && sizeBytes.max === undefined
                        ? undefined
                        : sizeBytes,
                  });
                }}
              />
            </label>
          ))}
          {/* OM050: refuse releases that call themselves abridged */}
          <div className="min-w-0 sm:col-span-2">
            <Toggle
              id="audiobook-unabridged-only"
              label={t("om050.unabridgedOnly")}
              checked={value.unabridgedOnly === true}
              onChange={(enabled) => {
                const { unabridgedOnly: _previous, ...rest } = value;
                void _previous;
                onChange(enabled ? { ...rest, unabridgedOnly: true } : rest);
              }}
            />
            <p className="mt-1 text-meta text-ink-3">{t("om050.unabridgedOnlyHint")}</p>
          </div>
        </div>
      )}
    </fieldset>
  );
}
