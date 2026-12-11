/** A calendar date with only the precision actually supplied, never a timestamp. */
export function isPartialCalendarDate(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 10 ||
    /\p{Cc}/u.test(value) ||
    !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value)
  )
    return false;
  const [year, month, day] = value.split("-").map(Number);
  const leap = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    !!year &&
    (month === undefined || (month >= 1 && month <= 12)) &&
    (day === undefined || (day >= 1 && day <= days[month! - 1]!))
  );
}

export interface AlbumDateChanges {
  year?: number | null;
  firstReleaseDate?: string | null;
}

export function albumDateCandidateFields(
  current: {
    year: number | null;
    firstReleaseDate: string | null;
    yearLocked: boolean;
    dateLocked: boolean;
  },
  changes: AlbumDateChanges
): Array<"year" | "firstReleaseDate"> {
  const fields = (["year", "firstReleaseDate"] as const).filter(
    (field) => changes[field] !== undefined
  );
  const locked = { year: current.yearLocked, firstReleaseDate: current.dateLocked };
  const year = changes.year !== undefined && !locked.year ? changes.year : current.year;
  const date =
    changes.firstReleaseDate !== undefined && !locked.firstReleaseDate
      ? changes.firstReleaseDate
      : current.firstReleaseDate;
  if (date !== null && Number(date.slice(0, 4)) !== year) return fields;
  return fields.filter((field) => locked[field]);
}
