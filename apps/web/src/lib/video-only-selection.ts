const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|webm|ts|m2ts|mpg|mpeg)$/i;
const SUBTITLE = /\.(srt|ass|ssa|sub|idx|sup|vtt)$/i;
const EXTRA = /(^|[\\/._ -])(sample|trailers?|featurettes?|extras?|bonus|behind[._ -]the[._ -]scenes|deleted[._ -]scenes|interviews?|making[._ -]of)([\\/._ -]|$)/i;

export interface SelectableFile {
  index: number;
  path: string;
  priority: string;
}

/**
 * OP040: "video only" for a pack — samples, extras, trailers, nfo/text/images and other side files
 * go to `skip`; the main video files and subtitles stay as they are. Files already skipped are left
 * alone. When no main video file can be recognised the selection is empty: the preset never skips
 * every file of a job on a guess.
 */
export function videoOnlySelection(files: readonly SelectableFile[]): Record<number, "skip"> {
  const main = files.filter((file) => VIDEO.test(file.path) && !EXTRA.test(file.path));
  if (main.length === 0) return {};
  const selection: Record<number, "skip"> = {};
  for (const file of files) {
    if (file.priority === "skip") continue;
    const keep = (VIDEO.test(file.path) && !EXTRA.test(file.path)) || (SUBTITLE.test(file.path) && !EXTRA.test(file.path));
    if (!keep) selection[file.index] = "skip";
  }
  return selection;
}
