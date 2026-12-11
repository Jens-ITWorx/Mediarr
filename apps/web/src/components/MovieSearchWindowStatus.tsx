import { readMovieSearchWindow } from "../lib/movie-search-window.js";
import { formatDate } from "../lib/format.js";
import { t } from "../i18n/messages.js";
export function MovieSearchWindowStatus({ window }: { window: unknown }) {
  if (window === undefined || window === null) return null;
  const value = readMovieSearchWindow(window);
  return <p className="mt-1 text-meta text-ink-3">{value?.searchFrom ? t("movieWindow.searchFrom", { date: formatDate(value.searchFrom), region: value.region }) : value?.state === "not-applicable" ? t("movieWindow.baselineApplies") : t("movieWindow.dateUnknown")}</p>;
}
