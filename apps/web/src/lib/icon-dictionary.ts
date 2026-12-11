/**
 * VI119: one icon per concept, so the same idea looks the same on every screen. Search is a
 * magnifier, automatic search is the magnifier with a bolt, ownership is a shield and import is an
 * inbox tray. Screens name the concept, never the glyph.
 */
export const CONCEPT_ICONS = {
  search: { icon: "search" },
  autoSearch: { icon: "search", badge: "bolt" },
  ownership: { icon: "shield" },
  import: { icon: "move_to_inbox" },
} as const satisfies Record<string, { icon: string; badge?: string }>;

export type IconConcept = keyof typeof CONCEPT_ICONS;

export function conceptIcon(concept: IconConcept): { icon: string; badge: string | null } {
  const entry: { icon: string; badge?: string } = CONCEPT_ICONS[concept];
  return { icon: entry.icon, badge: entry.badge ?? null };
}
