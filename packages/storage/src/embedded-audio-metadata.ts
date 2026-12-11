export interface EmbeddedAudioMetadata {
  version: 1;
  title: string | null;
  chapters: { idx: number; title: string | null; startSeconds: number; endSeconds: number | null }[];
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function title(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value : undefined;
}
function taggedTitle(tags: unknown) {
  if (tags === undefined || tags === null) return null;
  if (!object(tags) || tags.title !== undefined && tags.TITLE !== undefined && tags.title !== tags.TITLE) return undefined;
  return title(tags.title ?? tags.TITLE);
}
function seconds(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number" || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 31_536_000 ? number : null;
}
/** Only an explicitly returned complete chapter array certifies this inspection; no title synthesis. */
export function readEmbeddedAudioMetadata(raw: unknown): EmbeddedAudioMetadata | undefined {
  if (!object(raw) || !Array.isArray(raw.chapters) || raw.chapters.length > 2000 || !object(raw.format)) return undefined;
  const duration = seconds(raw.format.duration), name = taggedTitle(raw.format.tags);
  if (duration === null || name === undefined) return undefined;
  const chapters: EmbeddedAudioMetadata["chapters"] = [];
  let previousEnd = 0;
  for (const [idx, item] of raw.chapters.entries()) {
    if (!object(item)) return undefined;
    const start = seconds(item.start_time), end = item.end_time === undefined ? null : seconds(item.end_time), name = taggedTitle(item.tags);
    if (start === null || name === undefined || start < previousEnd - 0.001 || start > duration + 0.001 || end !== null && (end <= start || end > duration + 0.001) || item.end_time !== undefined && end === null) return undefined;
    chapters.push({ idx, title: name, startSeconds: start, endSeconds: end });
    previousEnd = end ?? start;
  }
  const result: EmbeddedAudioMetadata = { version: 1, title: name, chapters };
  return Buffer.byteLength(JSON.stringify(result)) <= 32768 ? result : undefined;
}
