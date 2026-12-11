/**
 * FS065 — versions get a purpose name ("TV woonkamer", "Tablet onderweg") instead of a slot code.
 * The purpose is the slot's label in the shared version setup; keys, roots and policies stay as
 * they are, so renaming never moves a file or changes what is searched.
 */
export const VERSION_PURPOSE_MAX = 64;

export interface PurposeSlot {
  key: string;
  label: string;
  [field: string]: unknown;
}

export type PurposeResult<T extends PurposeSlot> =
  | { kind: "unchanged" }
  | { kind: "invalid"; key: string }
  | { kind: "changed"; slots: T[] };

/** The slots with new labels applied; blank, too long or duplicate names are refused. */
export function applyVersionPurposes<T extends PurposeSlot>(
  slots: readonly T[],
  drafts: Readonly<Record<string, string>>
): PurposeResult<T> {
  const next = slots.map((slot) => {
    const draft = drafts[slot.key];
    return draft === undefined ? slot : { ...slot, label: draft.trim().replace(/\s+/g, " ") };
  });
  const seen = new Set<string>();
  for (const slot of next) {
    const name = slot.label;
    if (!name || name.length > VERSION_PURPOSE_MAX || /[\u0000-\u001f\u007f]/.test(name)) return { kind: "invalid", key: slot.key };
    const folded = name.toLocaleLowerCase();
    if (seen.has(folded)) return { kind: "invalid", key: slot.key };
    seen.add(folded);
  }
  const changed = next.some((slot, index) => slot.label !== slots[index]!.label);
  return changed ? { kind: "changed", slots: next } : { kind: "unchanged" };
}
