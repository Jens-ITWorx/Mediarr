import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { lstatSourceIdentity, sameSourceObject, type SourceObjectIdentity } from "./fsops.js";

const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_BLOCKS = 128;
const MAX_COMMENT_BYTES = 1024 * 1024;
const MAX_COMMENT_FIELDS = 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function invalid(reason: string): never {
  throw new Error(`FLAC preservation: ${reason}`);
}

export interface FlacPreservationEvidence {
  identity: SourceObjectIdentity;
  sha256: string;
  mtimeNs: string;
  ctimeNs: string;
  audio: {
    offset: number;
    bytes: number;
    sha256: string;
    sampleRate: number;
    channels: number;
    bitsPerSample: number;
    totalSamples: number;
  };
  metadata: { type: number; bytes: number; sha256: string }[];
  comments: { vendor: string; entries: string[] } | null;
  padding: { blocks: number; bytes: number; lastBlockBytes: number | null };
}

function identity(stats: BigIntStats): SourceObjectIdentity {
  const sizeBytes = Number(stats.size);
  if (!stats.isFile() || !Number.isSafeInteger(sizeBytes) || sizeBytes < 42)
    invalid("not a bounded regular media file");
  return {
    deviceId: String(stats.dev),
    inode: String(stats.ino),
    type: "file",
    sizeBytes,
    linkCount: Number(stats.nlink),
  };
}

function comments(bytes: Buffer) {
  if (bytes.length > MAX_COMMENT_BYTES) invalid("comment bytes exceed the limit");
  let offset = 0;
  const integer = () => {
    if (offset + 4 > bytes.length) invalid("truncated comment length");
    const value = bytes.readUInt32LE(offset);
    offset += 4;
    return value;
  };
  const string = () => {
    const length = integer();
    if (offset + length > bytes.length) invalid("truncated comment string");
    const value = utf8.decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  const vendor = string();
  const count = integer();
  if (count > MAX_COMMENT_FIELDS) invalid("comment count exceeds the limit");
  const entries = Array.from({ length: count }, () => {
    const value = string();
    const separator = value.indexOf("=");
    if (
      separator < 1 ||
      separator > 256 ||
      !/^[\x20-\x3c\x3e-\x7e]+$/.test(value.slice(0, separator))
    )
      invalid("invalid comment field name");
    return value;
  });
  if (offset !== bytes.length) invalid("unexplained comment bytes");
  return { vendor, entries };
}

/** Metadata framing and exact byte preservation, not a FLAC decoder or tag writer. */
export async function readFlacPreservationHandle(
  handle: FileHandle,
  options: { expected?: SourceObjectIdentity; signal?: AbortSignal } = {}
): Promise<FlacPreservationEvidence> {
  options.signal?.throwIfAborted();
  const before = await handle.stat({ bigint: true });
  const captured = identity(before);
  if (options.expected && !sameSourceObject(captured, options.expected))
    invalid("opened object differs from review");
  let position = 0;
  const hash = createHash("sha256");
  const exactly = async (length: number) => {
    if (position + length > captured.sizeBytes) invalid("truncated metadata");
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      options.signal?.throwIfAborted();
      const read = await handle.read(bytes, offset, length - offset, position + offset);
      options.signal?.throwIfAborted();
      if (!read.bytesRead) invalid("unexpected metadata EOF");
      offset += read.bytesRead;
    }
    position += length;
    hash.update(bytes);
    return bytes;
  };
  if (!(await exactly(4)).equals(Buffer.from("fLaC"))) invalid("not native FLAC");
  const metadata: FlacPreservationEvidence["metadata"] = [];
  let parsedComments: FlacPreservationEvidence["comments"] = null;
  let streamInfo: Buffer | undefined;
  const padding: FlacPreservationEvidence["padding"] = {
    blocks: 0,
    bytes: 0,
    lastBlockBytes: null,
  };
  let terminated = false;
  for (let index = 0; index < MAX_METADATA_BLOCKS; index++) {
    const header = await exactly(4);
    const type = header[0]! & 127,
      last = !!(header[0]! & 128);
    const length = header.readUIntBE(1, 3);
    if (type > 6 || (index === 0 && type !== 0)) invalid("unsupported metadata layout");
    if (position + length > MAX_METADATA_BYTES) invalid("metadata bytes exceed the limit");
    if (type === 4 && length > MAX_COMMENT_BYTES) invalid("comment bytes exceed the limit");
    const bytes = await exactly(length);
    if (type === 0) {
      if (index !== 0 || length !== 34) invalid("ambiguous STREAMINFO");
      streamInfo = bytes;
    }
    if (type === 4) {
      if (parsedComments) invalid("ambiguous comments");
      parsedComments = comments(bytes);
    } else if (type === 1) {
      padding.blocks++;
      padding.bytes += length;
      if (last) padding.lastBlockBytes = length;
    } else metadata.push({ type, bytes: length, sha256: digest(bytes) });
    if (last) {
      terminated = true;
      break;
    }
  }
  if (!terminated || !streamInfo || position >= captured.sizeBytes)
    invalid("missing metadata termination or audio payload");
  const packed = streamInfo.readBigUInt64BE(10);
  const sampleRate = Number(packed >> 44n),
    channels = Number((packed >> 41n) & 7n) + 1;
  const bitsPerSample = Number((packed >> 36n) & 31n) + 1,
    totalSamples = Number(packed & 0xfffffffffn);
  if (!sampleRate || bitsPerSample < 4 || !totalSamples)
    invalid("unknown audio timeline or precision");
  const audioOffset = position;
  const audioHash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  while (position < captured.sizeBytes) {
    options.signal?.throwIfAborted();
    const read = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, captured.sizeBytes - position),
      position
    );
    options.signal?.throwIfAborted();
    if (!read.bytesRead) invalid("unexpected audio EOF");
    const bytes = buffer.subarray(0, read.bytesRead);
    hash.update(bytes);
    audioHash.update(bytes);
    position += read.bytesRead;
  }
  const after = await handle.stat({ bigint: true });
  if (
    !sameSourceObject(captured, identity(after)) ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    invalid("content changed during inspection");
  options.signal?.throwIfAborted();
  return {
    identity: captured,
    sha256: hash.digest("hex"),
    mtimeNs: String(before.mtimeNs),
    ctimeNs: String(before.ctimeNs),
    audio: {
      offset: audioOffset,
      bytes: position - audioOffset,
      sha256: audioHash.digest("hex"),
      sampleRate,
      channels,
      bitsPerSample,
      totalSamples,
    },
    metadata,
    comments: parsedComments,
    padding,
  };
}

export async function readFlacPreservation(
  filePath: string,
  options: { expected?: SourceObjectIdentity; signal?: AbortSignal } = {}
): Promise<FlacPreservationEvidence> {
  options.signal?.throwIfAborted();
  const initial = await lstatSourceIdentity(filePath);
  if (initial.type !== "file" || (options.expected && !sameSourceObject(initial, options.expected)))
    invalid("path differs from reviewed regular file");
  const handle = await open(filePath, "r");
  try {
    const result = await readFlacPreservationHandle(handle, { ...options, expected: initial });
    if (!sameSourceObject(result.identity, await lstatSourceIdentity(filePath)))
      invalid("path changed during inspection");
    return result;
  } finally {
    await handle.close();
  }
}

function reviewedTitle(title: string) {
  if (
    typeof title !== "string" ||
    !title.length ||
    title.length > 1000 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(title) ||
    Buffer.from(title).toString("utf8") !== title
  )
    invalid("invalid reviewed title");
  return title;
}
/**
 * Optional profile-managed Vorbis comments (master TODO 277). Each is written only when a reviewed
 * retag explicitly proposes it; every other comment (ReplayGain, ratings, unknown fields) is retained.
 */
export const flacManagedTextFields = {
  artist: "ARTIST",
  albumArtist: "ALBUMARTIST",
  date: "DATE",
  musicBrainzReleaseId: "MUSICBRAINZ_ALBUMID",
  musicBrainzRecordingId: "MUSICBRAINZ_TRACKID",
} as const;
export type FlacManagedTextField = keyof typeof flacManagedTextFields;
export type FlacReviewedTags = {
  title: string;
  album: string;
  discNumber: number;
  trackNumber: number;
} & { [K in FlacManagedTextField]?: string | undefined };
/**
 * A profile retag may set any non-empty subset: a core tag absent here is not removed or
 * re-rendered, so its raw comments (zero-padded numbers, duplicates) stay byte-identical.
 */
export type FlacRetagTags = {
  title?: string | undefined;
  album?: string | undefined;
  discNumber?: number | undefined;
  trackNumber?: number | undefined;
} & { [K in FlacManagedTextField]?: string | undefined };
const mbidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function managedTextEntries(tags: FlacRetagTags): string[] {
  const entries: string[] = [];
  for (const [key, name] of Object.entries(flacManagedTextFields) as [
    FlacManagedTextField,
    string,
  ][]) {
    const value = tags[key];
    if (value === undefined) continue;
    if (key.startsWith("musicBrainz") && !mbidPattern.test(value))
      invalid("invalid reviewed MusicBrainz identifier");
    entries.push(`${name}=${reviewedTitle(value)}`);
  }
  return entries;
}
export function flacReviewedTagEntries(
  tags: FlacRetagTags,
  source?: FlacPreservationEvidence
): string[] {
  const core = ["album", "discNumber", "title", "trackNumber"];
  const keys = Object.keys(tags);
  const present = keys.filter((key) => tags[key as keyof FlacRetagTags] !== undefined);
  const number = (value: number | undefined, max: number) =>
    value === undefined || (Number.isInteger(value) && value >= 1 && value <= max);
  if (
    !present.length ||
    keys.some((key) => !core.includes(key) && !(key in flacManagedTextFields)) ||
    !number(tags.discNumber, 1000) ||
    !number(tags.trackNumber, 10000)
  )
    invalid("invalid reviewed tags");
  const numberEntry = (name: string, value: number, limit: number) => {
    const names = name === "DISCNUMBER" ? [name, "DISC"] : [name, "TRACK", "TRACK_NUMBER"];
    const existing =
      source?.comments?.entries.filter((entry) => names.includes(field(entry))) ?? [];
    const suffixes = existing.map((entry) => {
      const match = /^(\d{1,5})(\/\d{1,5})?$/.exec(entry.slice(entry.indexOf("=") + 1));
      if (
        !match ||
        Number(match[1]) < 1 ||
        Number(match[1]) > limit ||
        (match[2] && (Number(match[2].slice(1)) < value || Number(match[2].slice(1)) > limit))
      )
        invalid("numbering requires an explicit total review");
      return match[2] ?? "";
    });
    if (new Set(suffixes).size > 1) invalid("ambiguous numbering totals require review");
    if (name === "TRACKNUMBER") {
      const totals = (source?.comments?.entries ?? [])
        .filter((entry) => ["TRACKTOTAL", "TOTALTRACKS"].includes(field(entry)))
        .map((entry) => {
          const text = entry.slice(entry.indexOf("=") + 1);
          if (!/^\d{1,5}$/.test(text) || Number(text) < value || Number(text) > limit)
            invalid("track totals require an explicit review");
          return Number(text);
        });
      if (
        new Set(totals).size > 1 ||
        (totals.length && suffixes[0] && totals[0] !== Number(suffixes[0].slice(1)))
      )
        invalid("conflicting track totals require review");
    }
    return `${name}=${value}${suffixes[0] ?? ""}`;
  };
  return [
    ...(tags.title !== undefined ? [`TITLE=${reviewedTitle(tags.title)}`] : []),
    ...(tags.album !== undefined ? [`ALBUM=${reviewedTitle(tags.album)}`] : []),
    ...(tags.discNumber !== undefined ? [numberEntry("DISCNUMBER", tags.discNumber, 1000)] : []),
    ...(tags.trackNumber !== undefined
      ? [numberEntry("TRACKNUMBER", tags.trackNumber, 10000)]
      : []),
    ...managedTextEntries(tags),
  ];
}
const field = (entry: string) => entry.slice(0, entry.indexOf("=")).toUpperCase();
export function flacEditedTagFields(replacements: string[]): string[] {
  const fields = new Set(replacements.map(field));
  if (fields.has("DISCNUMBER")) fields.add("DISC");
  if (fields.has("TRACKNUMBER")) {
    fields.add("TRACK");
    fields.add("TRACK_NUMBER");
  }
  if (fields.has("ALBUMARTIST")) {
    fields.add("ALBUM ARTIST");
    fields.add("ALBUM_ARTIST");
  }
  return [...fields];
}
/** Current values of a managed Vorbis comment (all entries, every alias the writer replaces). */
export function flacCommentValues(source: FlacPreservationEvidence, name: string): string[] {
  const names = flacEditedTagFields([`${name}=`]);
  return (source.comments?.entries ?? [])
    .filter((entry) => names.includes(field(entry)))
    .map((entry) => entry.slice(entry.indexOf("=") + 1));
}
function retainedEntries(source: FlacPreservationEvidence, replacements: string[]) {
  if (!source.comments) invalid("a pre-existing comment block is required");
  const fields = new Set(flacEditedTagFields(replacements));
  return source.comments.entries.filter((entry) => !fields.has(field(entry)));
}

/** Conservative first subset: a single trailing padding block covers the complete title delta. */
export function planFlacTitleEdit(source: FlacPreservationEvidence, title: string) {
  reviewedTitle(title);
  const plan = planEdit(source, [`TITLE=${title}`]);
  return { title, ...plan };
}
export function planFlacTagEdit(source: FlacPreservationEvidence, tags: FlacRetagTags) {
  return { tags, ...planEdit(source, flacReviewedTagEntries(tags, source)) };
}
function planEdit(source: FlacPreservationEvidence, replacements: string[]) {
  if (!source.comments) invalid("a pre-existing comment block is required");
  // FLAC's RFC permits '~'; the pinned Xiph1.4.2 writer implements the older Vorbis bound.
  if (
    source.comments.entries.some(
      (entry) => !/^[\x20-\x3c\x3e-\x7d]+$/.test(entry.slice(0, entry.indexOf("=")))
    )
  )
    invalid("comment field unsupported by the pinned writer");
  const retained = retainedEntries(source, replacements);
  const resultingEntries = [...retained, ...replacements];
  const resultingCommentBytes =
    8 +
    Buffer.byteLength(source.comments.vendor) +
    resultingEntries.reduce((sum, entry) => sum + 4 + Buffer.byteLength(entry), 0);
  if (resultingEntries.length > MAX_COMMENT_FIELDS || resultingCommentBytes > MAX_COMMENT_BYTES)
    invalid("resulting comment evidence exceeds the limit");
  const commentBytes = (entries: string[]) =>
    entries.reduce((sum, entry) => sum + 4 + Buffer.byteLength(entry), 0);
  const metadataDeltaBytes = commentBytes(resultingEntries) - commentBytes(source.comments.entries);
  if (
    source.padding.blocks !== 1 ||
    source.padding.lastBlockBytes === null ||
    source.padding.lastBlockBytes < Math.max(0, metadataDeltaBytes) + 4
  )
    invalid("insufficient supported trailing padding");
  return { metadataDeltaBytes, paddingBytes: source.padding.lastBlockBytes };
}

export function assertFlacTitlePreserved(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  title: string
): void {
  reviewedTitle(title);
  assertPreserved(source, derived, [`TITLE=${title}`]);
}
export function assertFlacTagsPreserved(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  tags: FlacRetagTags
): void {
  assertPreserved(source, derived, flacReviewedTagEntries(tags, source));
}
function assertPreserved(
  source: FlacPreservationEvidence,
  derived: FlacPreservationEvidence,
  replacements: string[]
): void {
  if (!source.comments || !derived.comments) invalid("missing comment evidence");
  const expectedEntries = [...retainedEntries(source, replacements), ...replacements];
  const { offset: _sourceOffset, ...sourceAudio } = source.audio;
  const { offset: _derivedOffset, ...derivedAudio } = derived.audio;
  if (
    JSON.stringify(sourceAudio) !== JSON.stringify(derivedAudio) ||
    JSON.stringify(source.metadata) !== JSON.stringify(derived.metadata) ||
    source.comments.vendor !== derived.comments.vendor ||
    JSON.stringify(expectedEntries) !== JSON.stringify(derived.comments.entries)
  )
    invalid("tag correction changed retained media evidence");
}
