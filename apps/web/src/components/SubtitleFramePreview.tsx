import { useState } from "react";
import { t } from "../i18n/messages.js";
import { cueClock, previewCueChoices, type PreviewCue } from "../lib/subtitle-frame-preview.js";
import { SelectInput } from "./ui/index.js";

/** Subtitles are drawn as a player draws them: white with a dark outline, whatever the app theme. */
const SUBTITLE_STYLE = {
  color: "#ffffff",
  textShadow: "0 0 3px rgb(0 0 0 / 0.95), 0 2px 4px rgb(0 0 0 / 0.9)",
} as const;

/**
 * VI059: one chosen cue as it reads on screen, at the bottom of a 16:9 frame over the title's
 * backdrop, at its new (shifted) time. Without cue text the frame is not drawn; without a backdrop
 * the frame is a plain dark field.
 */
export function SubtitleFramePreview({
  cues,
  backdropUrl,
  textHidden,
}: {
  cues: readonly PreviewCue[];
  backdropUrl: string | null;
  textHidden: boolean;
}) {
  const choices = previewCueChoices(cues);
  const [picked, setPicked] = useState(0);
  const [backdropFailed, setBackdropFailed] = useState(false);
  if (textHidden) return <p className="mt-2 text-xs text-ink-3">{t("subtitleFrame.hidden")}</p>;
  if (choices.length === 0) return <p className="mt-2 text-xs text-ink-3">{t("subtitleFrame.noText")}</p>;
  const choice = choices.find((item) => item.index === picked) ?? choices[0]!;
  const cue = cues[choice.index]!;
  return (
    <figure className="mt-3 grid gap-2">
      <label className="grid gap-1 text-xs text-ink-2">
        {t("subtitleFrame.pick")}
        <SelectInput value={String(choice.index)} onChange={(event) => setPicked(Number(event.target.value))}>
          {choices.map((item) => (
            <option key={item.index} value={item.index}>
              {item.label}
            </option>
          ))}
        </SelectInput>
      </label>
      <div className="relative aspect-video w-full max-w-xl overflow-hidden rounded-control bg-deep">
        {backdropUrl && !backdropFailed && (
          <img
            src={backdropUrl}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setBackdropFailed(true)}
            className="absolute inset-0 h-full w-full object-cover"
          />
        )}
        <div className="absolute inset-x-0 bottom-0 px-[6%] pb-[5%] text-center" aria-live="polite">
          {cue.text!.map((line, index) => (
            <p key={index} className="text-[clamp(0.8rem,2.6vw,1.25rem)] font-medium leading-snug" style={SUBTITLE_STYLE}>
              {line}
            </p>
          ))}
        </div>
      </div>
      <figcaption className="text-xs text-ink-3">
        {t("subtitleFrame.caption", { from: cueClock(cue.syncedStartMs), to: cueClock(cue.syncedEndMs), was: cueClock(cue.startMs) })}
      </figcaption>
    </figure>
  );
}
