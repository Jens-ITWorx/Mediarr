/**
 * ST013: a link straight to one settings field. The address keeps the page and its query (an open
 * editor stays open) and adds the field's id as the fragment; opening it scrolls to the field and
 * highlights it briefly.
 */
export function fieldLink(location: { origin: string; pathname: string; search: string }, fieldId: string): string {
  return `${location.origin}${location.pathname}${location.search}#${encodeURIComponent(fieldId)}`;
}

/** Whether the current fragment points at this field (fragments arrive percent-encoded). */
export function hashTargetsField(hash: string, fieldId: string): boolean {
  if (!hash.startsWith("#") || hash.length < 2) return false;
  try {
    return decodeURIComponent(hash.slice(1)) === fieldId;
  } catch {
    return false;
  }
}

/** How long the highlight stays after arriving through a field link. */
export const FIELD_FLASH_MS = 2400;
