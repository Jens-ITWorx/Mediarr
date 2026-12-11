import { Link } from "@tanstack/react-router";
import type { CalendarEntry } from "../lib/calendar.js";
import { calendarBookSeriesAnnouncement } from "../lib/calendar-book-series.js";
import { formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
export function CalendarBookSeriesHandoff({ entry, compact = false }: { entry: CalendarEntry; compact?: boolean }) {
  const announcement = calendarBookSeriesAnnouncement(entry);
  if (!announcement) return null;
  return <span className="mt-1 block text-meta">
    {!compact && <span className="block text-ink-3">{t("calendarBookSeries.recorded", { series: announcement.seriesName, position: formatNumber(announcement.seriesPosition), source: t(`calendarBookSeries.source.${announcement.dateSource}`) })}</span>}
    <Link to="/books/authors/$id" params={{ id: announcement.authorId }} hash={`book-series-work-${entry.id}`} className="inline-flex min-h-8 items-center rounded-control px-1 text-meta font-medium text-accent underline outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label={t("calendarBookSeries.followNamed", { title: entry.title })}>{t("calendarBookSeries.follow")}</Link>
  </span>;
}
