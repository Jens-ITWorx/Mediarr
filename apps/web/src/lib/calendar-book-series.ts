import { z } from "zod";
import { isCalendarDate, type CalendarEntry } from "./calendar.js";
const schema = z.object({ authorId: z.string().uuid(), seriesName: z.string().trim().min(1).max(2000), seriesPosition: z.number().finite().nonnegative(), previousWorkId: z.string().uuid(), dateSource: z.enum(["googlebooks", "openlibrary", "manual"]), followPath: z.string() });
export function calendarBookSeriesAnnouncement(entry: CalendarEntry) {
  const parsed = schema.safeParse(entry.bookSeriesAnnouncement);
  if (!parsed.success || entry.domain !== "book" || !z.string().uuid().safeParse(entry.id).success || entry.parentId !== entry.id || !isCalendarDate(entry.date) || entry.at !== null || entry.releaseType !== "published" || entry.route !== `/books/${entry.id}` || parsed.data.previousWorkId === entry.id || parsed.data.followPath !== `/books/works/${entry.id}/series-follow`) return null;
  return parsed.data;
}
