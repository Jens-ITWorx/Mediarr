/** Calibre handoff settings helpers for the Integrations editor. */
export const CALIBRE_DEFAULT_MAX_MIB = 512;
export const CALIBRE_MAX_MIB = 2048;
/** The Calibre upload cap the owner typed, or null when it is not a whole number in range. */
export function calibreMaxMiB(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return null;
  const mib = Number(trimmed);
  return mib >= 1 && mib <= CALIBRE_MAX_MIB ? mib : null;
}
/** Library choices from the Calibre detail answer (library-info), or null when not loaded. */
export function calibreLibraryChoices(data: Record<string, unknown> | undefined): { id: string; name: string; default: boolean }[] | null {
  if (!data || !Array.isArray(data.libraries)) return null;
  const out = data.libraries.filter((library): library is { id: string; name: string; default?: unknown } =>
    !!library && typeof library === "object" && typeof (library as { id?: unknown }).id === "string" && typeof (library as { name?: unknown }).name === "string");
  return out.length ? out.map((library) => ({ id: library.id, name: library.name, default: library.default === true })) : null;
}
