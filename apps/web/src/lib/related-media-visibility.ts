/**
 * FS024: an empty Related media section is not drawn. The detail response carries how many links
 * the title has; with zero links the section appears only after "Link related media" is chosen in
 * the More menu. An unknown count (older server) keeps the section, as before.
 */
export const RELATED_MEDIA_LINK_EVENT = "mediarr:related-media-link";

export function relatedMediaVisible(count: unknown, requested: boolean): boolean {
  if (requested) return true;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return true;
  return count > 0;
}

/** The More-menu action is offered only when the title is known to have no links yet. */
export function offerRelatedMediaLink(count: unknown, canEdit: boolean): boolean {
  return canEdit && count === 0;
}
