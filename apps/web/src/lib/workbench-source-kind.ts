/**
 * OP101: samples and extras (trailers, featurettes, deleted scenes …) are listed after the main
 * files in the import workbench, with a chip, so they are not mistaken for the feature.
 * Classification is by path only and never removes or skips a file.
 */
export type SourceFileKind = "main" | "sample" | "extra";

const EXTRA_FOLDERS = /(^|\/)(extras?|featurettes?|behind[ ._-]?the[ ._-]?scenes|deleted[ ._-]?scenes|interviews?|trailers?|shorts|scenes|bonus|other)(\/)/i;
const EXTRA_SUFFIX = /[ ._-](trailer|featurette|behindthescenes|deleted|deletedscene|interview|scene|short|other)\.[a-z0-9]+$/i;
const SAMPLE = /(^|\/)samples?(\/)|(^|[ ._\-/])sample\.[a-z0-9]+$|[._-]sample[._-]/i;

export function sourceFileKind(relativePath: string): SourceFileKind {
  const path = relativePath.replace(/\\/g, "/");
  if (SAMPLE.test(path)) return "sample";
  if (EXTRA_FOLDERS.test(path) || EXTRA_SUFFIX.test(path)) return "extra";
  return "main";
}

/** Stable: main files keep their order, then samples and extras keep theirs. */
export function orderSourceFiles<T extends { relativePath: string }>(files: readonly T[]): T[] {
  const main: T[] = [];
  const rest: T[] = [];
  for (const file of files) (sourceFileKind(file.relativePath) === "main" ? main : rest).push(file);
  return [...main, ...rest];
}
