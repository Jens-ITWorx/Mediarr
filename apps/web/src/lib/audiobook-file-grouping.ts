/**
 * OM052 — group loose audiobook files into one book (review only). Pure helpers: which files are
 * audio, the chapter order their names imply, and warnings about gaps/duplicates. Nothing here
 * touches a file; the chosen group is handed to the existing guarded audiobook import route.
 */
export const AUDIO_EXTENSIONS = [".mp3", ".m4a", ".m4b", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wav", ".wma"] as const;
/** The import route accepts at most this many parts in one request. */
export const MAX_GROUP_FILES = 500;

export const isAudioFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension));
};

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const folderOf = (path: string) => {
  const parts = path.split(/[\\/]/);
  parts.pop();
  return parts.join("/");
};

/** disc/part number and track number read from a file name; null when not stated */
export function partNumbers(name: string): { disc: number | null; track: number | null } {
  const stem = baseName(name).replace(/\.[^.]+$/, "");
  const disc = /(?:^|[^a-z])(?:cd|disc|disk|deel|part)[\s._-]*(\d{1,3})/i.exec(stem);
  const rest = disc ? stem.slice(0, disc.index) + " " + stem.slice(disc.index + disc[0].length) : stem;
  const track = /(?:^|[^\d])(\d{1,4})(?!\d)/.exec(rest);
  return { disc: disc ? Number(disc[1]) : null, track: track ? Number(track[1]) : null };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export interface ChapterPreview {
  order: { path: string; name: string; disc: number | null; track: number | null }[];
  /** more than one source folder in the group (a merge) */
  folders: string[];
  /** track numbers that appear twice on the same disc */
  duplicates: number[];
  /** missing track numbers between the lowest and highest on a disc */
  gaps: number[];
  /** files without any number in their name */
  unnumbered: number;
}

/** The order the file names imply (disc, track, then natural name order) plus review warnings. */
export function chapterPreview(paths: readonly string[]): ChapterPreview {
  const order = [...new Set(paths)]
    .map((path) => ({ path, name: baseName(path), ...partNumbers(path) }))
    .sort((a, b) => (a.disc ?? 0) - (b.disc ?? 0) || (a.track ?? Number.MAX_SAFE_INTEGER) - (b.track ?? Number.MAX_SAFE_INTEGER) || collator.compare(a.name, b.name));
  const byDisc = new Map<number, number[]>();
  for (const row of order) if (row.track !== null) byDisc.set(row.disc ?? 0, [...(byDisc.get(row.disc ?? 0) ?? []), row.track]);
  const duplicates = new Set<number>(), gaps = new Set<number>();
  for (const tracks of byDisc.values()) {
    const seen = new Set<number>();
    for (const track of tracks) {
      if (seen.has(track)) duplicates.add(track);
      seen.add(track);
    }
    const min = Math.min(...tracks), max = Math.max(...tracks);
    if (max - min <= 2000) for (let n = min; n <= max; n++) if (!seen.has(n)) gaps.add(n);
  }
  return {
    order,
    folders: [...new Set(order.map((row) => folderOf(row.path)))].sort(collator.compare),
    duplicates: [...duplicates].sort((a, b) => a - b),
    gaps: [...gaps].sort((a, b) => a - b).slice(0, 50),
    unnumbered: order.filter((row) => row.track === null).length,
  };
}

/** Add (merge) or remove (split off) files; the group never holds duplicates or non-audio. */
export function toggleInGroup(group: readonly string[], path: string, include: boolean): string[] {
  if (!include) return group.filter((entry) => entry !== path);
  if (group.includes(path) || !isAudioFile(path) || group.length >= MAX_GROUP_FILES) return [...group];
  return [...group, path];
}
export function addAllAudio(group: readonly string[], paths: readonly string[]): string[] {
  let next = [...group];
  for (const path of paths) next = toggleInGroup(next, path, true);
  return next;
}
