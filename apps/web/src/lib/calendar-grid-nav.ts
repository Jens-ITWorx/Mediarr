/**
 * MA096: arrow-key movement between the days of a calendar grid (the WAI-ARIA grid pattern). Left
 * and Right move a day, Up and Down a week, Home and End to the start or end of the week. Movement
 * stops at the edges of the visible grid instead of wrapping, so a keyboard user always knows where
 * focus went. Returns the new index, or null when the key is not a grid key or nothing moves.
 */
export function moveInGrid(
  index: number,
  key: string,
  count: number,
  columns = 7
): number | null {
  if (count <= 0 || index < 0 || index >= count) return null;
  const column = index % columns;
  let next: number;
  switch (key) {
    case "ArrowLeft":
      next = index - 1;
      break;
    case "ArrowRight":
      next = index + 1;
      break;
    case "ArrowUp":
      next = index - columns;
      break;
    case "ArrowDown":
      next = index + columns;
      break;
    case "Home":
      next = index - column;
      break;
    case "End":
      next = Math.min(count - 1, index - column + columns - 1);
      break;
    default:
      return null;
  }
  if (next < 0 || next >= count || next === index) return null;
  return next;
}

/**
 * The one day that takes Tab in a roving grid: the remembered day when it is still shown, else
 * today, else the first day of the anchor month, else the first cell.
 */
export function initialGridDay(
  dates: readonly string[],
  remembered: string | null,
  today: string,
  monthPrefix: string | null
): string | null {
  if (dates.length === 0) return null;
  if (remembered && dates.includes(remembered)) return remembered;
  if (dates.includes(today)) return today;
  const inMonth = monthPrefix ? dates.find((date) => date.startsWith(monthPrefix)) : undefined;
  return inMonth ?? dates[0]!;
}
