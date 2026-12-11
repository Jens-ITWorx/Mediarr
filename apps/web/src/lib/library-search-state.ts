import { t } from "../i18n/messages.js";
import { qualityLabel } from "./quality-label.js";

/**
 * FS055 / VI063: next to "In library" in the add-title results — the current quality of a movie
 * ("Bluray-2160p"), "Missing" when no file is present, or "12 of 20 episodes" for a series, plus
 * "not followed" when it is not monitored. Unknown or malformed state shows nothing.
 */
export function librarySearchSummary(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const state = value as Record<string, unknown>;
  if (typeof state.monitored !== "boolean") return null;
  const followed = state.monitored ? "" : ` · ${t("fs055.notFollowed")}`;
  if (state.kind === "movie" && typeof state.hasFile === "boolean") {
    if (!state.hasFile) return `${t("fs055.missing")}${followed}`;
    const quality = typeof state.quality === "string" ? qualityLabel(state.quality) : null;
    return `${quality ?? t("fs055.qualityUnknown")}${followed}`;
  }
  if (
    state.kind === "series" &&
    Number.isInteger(state.episodesWithFile) &&
    Number.isInteger(state.episodesWanted) &&
    (state.episodesWithFile as number) >= 0 &&
    (state.episodesWanted as number) >= (state.episodesWithFile as number)
  )
    return `${t("fs055.episodes", { have: state.episodesWithFile as number, total: state.episodesWanted as number })}${followed}`;
  return null;
}
