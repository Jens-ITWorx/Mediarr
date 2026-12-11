/**
 * VI124 / MA053: on a phone the poster grid shows 2, 3 or 4 columns. Pinching out (spreading two
 * fingers) shows fewer, larger posters; pinching in shows more. The choice is remembered per library
 * next to that library's density choice, and the Display menu offers the same three steps for anyone
 * who cannot or does not want to pinch. Without a choice the grid keeps its automatic width rule.
 */
export type PhoneColumns = 2 | 3 | 4;
export const PHONE_COLUMNS: readonly PhoneColumns[] = [2, 3, 4];
/** Spread or squeeze needed before a pinch counts (a 20 % change in finger distance). */
export const PINCH_THRESHOLD = 1.2;
/** Below this width the phone column choice applies (Tailwind `sm`). */
export const PHONE_MAX_WIDTH = 639;

export function phoneColumnsKey(storageKey: string): string {
  return `${storageKey}.phoneColumns`;
}

export function readPhoneColumns(storage: Pick<Storage, "getItem"> | undefined, storageKey: string): PhoneColumns | null {
  try {
    const value = Number(storage?.getItem(phoneColumnsKey(storageKey)));
    return (PHONE_COLUMNS as readonly number[]).includes(value) ? (value as PhoneColumns) : null;
  } catch {
    return null;
  }
}

export function writePhoneColumns(storage: Pick<Storage, "setItem"> | undefined, storageKey: string, columns: PhoneColumns): void {
  try {
    storage?.setItem(phoneColumnsKey(storageKey), String(columns));
  } catch {
    /* this visit keeps the choice */
  }
}

/** The columns the automatic rule shows at this width (two below 400 px, three up to 639 px). */
export function automaticPhoneColumns(width: number): PhoneColumns {
  return width >= 400 ? 3 : 2;
}

/**
 * The next column count after a pinch. `scale` is the end finger distance over the start distance:
 * above the threshold the fingers spread (zoom in: fewer columns), below its inverse they squeezed.
 * A small movement, or a step past either end, changes nothing (null).
 */
export function columnsAfterPinch(current: PhoneColumns, scale: number): PhoneColumns | null {
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const index = PHONE_COLUMNS.indexOf(current);
  if (scale >= PINCH_THRESHOLD && index > 0) return PHONE_COLUMNS[index - 1]!;
  if (scale <= 1 / PINCH_THRESHOLD && index < PHONE_COLUMNS.length - 1) return PHONE_COLUMNS[index + 1]!;
  return null;
}

/** Distance between two touch points. */
export function touchDistance(a: { clientX: number; clientY: number }, b: { clientX: number; clientY: number }): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}
