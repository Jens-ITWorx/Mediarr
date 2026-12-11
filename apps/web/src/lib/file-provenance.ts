/**
 * FS030: when a title's files first arrived and, for a migrated library, which app they came from.
 * FS036: the edition a file name announces (Extended, IMAX ...), shown as a label next to the file.
 * Both read only data the detail response already carries.
 */

export interface ProvenanceFile {
  discovered_at?: string | undefined;
  media_info?: string | null | undefined;
  missing_since?: string | null | undefined;
}

function donorSource(mediaInfo: string | null | undefined): string | null {
  if (!mediaInfo) return null;
  try {
    const parsed: unknown = JSON.parse(mediaInfo);
    const source = parsed && typeof parsed === "object" ? (parsed as { source?: unknown }).source : null;
    if (typeof source !== "string" || !source.startsWith("donor:")) return null;
    const name = source.slice("donor:".length).trim();
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : null;
  } catch {
    return null;
  }
}

export function titleProvenance(files: readonly ProvenanceFile[]): { addedAt: string | null; donor: string | null } {
  let addedAt: string | null = null;
  let donor: string | null = null;
  for (const file of files) {
    if (file.missing_since) continue;
    const at = file.discovered_at ? Date.parse(file.discovered_at) : Number.NaN;
    if (Number.isFinite(at) && (addedAt === null || at < Date.parse(addedAt))) addedAt = file.discovered_at!;
    donor ??= donorSource(file.media_info);
  }
  return { addedAt, donor };
}

const EDITIONS: readonly [RegExp, string][] = [
  [/director'?s[ ._-]?cut/i, "Director's Cut"],
  [/\bextended\b/i, "Extended"],
  [/\bunrated\b/i, "Unrated"],
  [/\buncut\b/i, "Uncut"],
  [/\bimax\b/i, "IMAX"],
  [/\btheatrical\b/i, "Theatrical"],
  [/\bremastered\b/i, "Remastered"],
  [/\bcriterion\b/i, "Criterion"],
  [/\bfinal[ ._-]cut\b/i, "Final Cut"],
  [/\bspecial[ ._-]edition\b/i, "Special Edition"],
];

/** The edition names in a file name (not its folders), in a fixed order, without duplicates. */
export function editionsFromFileName(path: string): string[] {
  const name = path.split(/[\\/]/).pop() ?? path;
  // dots and underscores separate words in release names; \b treats them as word boundaries already
  return EDITIONS.filter(([pattern]) => pattern.test(name)).map(([, label]) => label);
}
