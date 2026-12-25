/**
 * The "imported category" a client moves finished downloads to. A new client sends it only when
 * filled; an edit sends `null` for an empty field, which the server treats as removing the stored
 * value (an omitted key would keep the old category).
 */
export function importedCategorySetting(input: {
  supported: boolean;
  value: string;
  isEdit: boolean;
}): { importedCategory?: string | null } {
  if (!input.supported) return {};
  const value = input.value.trim();
  if (value) return { importedCategory: value };
  return input.isEdit ? { importedCategory: null } : {};
}
