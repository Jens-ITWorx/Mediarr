/**
 * FS113: the collections a movie belongs to, as the server sent them. Fails closed: an entry
 * without a usable id, title or a sane "position of total" is dropped instead of drawn wrong.
 */
export interface HeroCollection {
  id: string;
  title: string;
  position: number;
  total: number;
}

export function heroCollections(value: unknown): HeroCollection[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): HeroCollection[] => {
    if (!entry || typeof entry !== "object") return [];
    const raw = entry as Record<string, unknown>;
    const { id, title, position, total } = raw;
    if (typeof id !== "string" || !id || typeof title !== "string" || !title.trim()) return [];
    if (!Number.isInteger(position) || !Number.isInteger(total)) return [];
    if ((position as number) < 1 || (position as number) > (total as number)) return [];
    return [{ id, title: title.trim(), position: position as number, total: total as number }];
  });
}
