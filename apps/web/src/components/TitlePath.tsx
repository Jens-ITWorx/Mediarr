import { STATIONS } from "../lib/pipeline-stations.js";
import type { TitlePathState } from "../lib/title-path.js";
import { ChainLine } from "./ChainLine.js";
import { t } from "../i18n/messages.js";

/**
 * Where this title stands on the chain. Subtitles are judged per file on their own page, so that
 * step never reads as done here.
 */
export function TitlePath({ state }: { state: TitlePathState }) {
  const at = STATIONS.findIndex(({ id }) => id === state.at);
  return (
    <div className="chain-figure title-path">
    <ChainLine walked={state.arrived ? 3 : Math.max(at, 0)} />
    <ol aria-label={t("titlePath.label")} className="flex">
      {STATIONS.map(({ id, label }, index) => {
        const current = id === state.at;
        const done = id !== "subtitles" && (state.arrived || (at > 0 && index < at));
        const word = current
          ? t(state.stuck ? "titlePath.stuck" : "titlePath.here")
          : done
            ? t("titlePath.done")
            : id === "subtitles"
              ? t("titlePath.elsewhere")
              : t("titlePath.later");
        return (
          <li
            key={id}
            aria-current={current ? "step" : undefined}
            data-done={done || undefined}
            data-alert={(current && state.stuck) || undefined}
            className="station relative min-w-0 flex-1 pr-1 text-label sm:pr-2 sm:text-meta"
          >
            <span className={`block truncate ${current ? "text-ink" : done ? "text-ink-2" : "text-ink-3"}`}>
              {t(label)}
            </span>
            <span
              className={`block sm:truncate ${current ? (state.stuck ? "text-warning" : "text-accent") : "text-ink-3 max-sm:sr-only"}`}
            >
              {word}
            </span>
          </li>
        );
      })}
    </ol>
    </div>
  );
}
