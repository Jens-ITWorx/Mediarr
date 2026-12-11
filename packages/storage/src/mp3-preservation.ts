import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { ReaderStream } from "jamp3/dist/lib/common/stream-reader.js";
import type { IID3V2 } from "jamp3";
import { ID3v2Reader } from "jamp3/dist/lib/id3v2/id3v2.reader.js";
import { ID3v2Writer } from "jamp3/dist/lib/id3v2/id3v2.writer.js";
import { readID3v2Frame } from "jamp3/dist/lib/id3v2/frames/id3v2.frame.read.js";
import { writeRawFrames } from "jamp3/dist/lib/id3v2/frames/id3v2.frame.write.js";
import { MemoryWriterStream } from "jamp3/dist/lib/common/stream-writer-memory.js";
import { lstatSourceIdentity, sameSourceObject, type SourceObjectIdentity } from "./fsops.js";
import { flacReviewedTagEntries, type FlacReviewedTags } from "./flac-preservation.js";

const MAX_TAG_BYTES = 1024 * 1024;
const fields = { title: "TIT2", album: "TALB", discNumber: "TPOS", trackNumber: "TRCK" } as const;
const albumArtistFrame = "TPE2";
const selected = new Set<string>(Object.values(fields));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function invalid(reason: string): never {
  throw new Error(`MP3 preservation: ${reason}`);
}
export interface Mp3PreservationEvidence {
  identity: SourceObjectIdentity;
  sha256: string;
  mtimeNs: string;
  ctimeNs: string;
  payload: { offset: number; bytes: number; sha256: string };
  header: IID3V2.TagHeader;
  frames: IID3V2.RawFrame[];
  retainedFrames: { id: string; bytes: number; sha256: string }[];
  tags: {
    title: string | null;
    album: string | null;
    discNumber: string | null;
    trackNumber: string | null;
  };
  paddingBytes: number;
  numberingTotals: { discNumber: string[]; trackNumber: string[] };
  /** Optional managed scope; legacy four-frame reviews preserve this frame raw, even if ambiguous. */
  albumArtist: { status: "absent" | "recorded" | "ambiguous"; value: string | null };
}
async function serialize(frames: IID3V2.RawFrame[], head: IID3V2.TagHeader, paddingSize: number) {
  const stream = new MemoryWriterStream();
  await new ID3v2Writer().write(stream, frames, head, { paddingSize });
  return stream.toBuffer();
}
async function exactly(handle: FileHandle, position: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    signal?.throwIfAborted();
    const read = await handle.read(bytes, offset, length - offset, position + offset);
    if (!read.bytesRead) invalid("truncated file");
    offset += read.bytesRead;
  }
  signal?.throwIfAborted();
  return bytes;
}

/** The pinned library owns parsing/writing; a raw round-trip refuses tolerant repairs. */
export async function readMp3PreservationHandle(
  handle: FileHandle,
  options: { expected?: SourceObjectIdentity; signal?: AbortSignal } = {}
): Promise<Mp3PreservationEvidence> {
  options.signal?.throwIfAborted();
  const before = await handle.stat({ bigint: true });
  const identity: SourceObjectIdentity = {
    deviceId: String(before.dev),
    inode: String(before.ino),
    type: "file",
    sizeBytes: Number(before.size),
    linkCount: Number(before.nlink),
  };
  if (
    !before.isFile() ||
    !Number.isSafeInteger(identity.sizeBytes) ||
    identity.sizeBytes < 14 ||
    (options.expected && !sameSourceObject(identity, options.expected))
  )
    invalid("opened object differs from review");
  const headBytes = await exactly(handle, 0, 10, options.signal);
  if (
    headBytes.toString("ascii", 0, 3) !== "ID3" ||
    ![3, 4].includes(headBytes[3]!) ||
    headBytes[4] !== 0 ||
    headBytes[5] !== 0 ||
    headBytes.subarray(6).some((byte) => byte > 127)
  )
    invalid("unsupported ID3 header or flags");
  const size = headBytes.subarray(6).reduce((value, byte) => value * 128 + byte, 0);
  if (size < 10 || size > MAX_TAG_BYTES || size + 14 > identity.sizeBytes)
    invalid("unbounded tag or missing payload");
  const tagBytes = Buffer.concat([headBytes, await exactly(handle, 10, size, options.signal)]);
  const reader = new ReaderStream();
  reader.buffers = [tagBytes];
  reader.buffersLength = tagBytes.length;
  const { tag } = await new ID3v2Reader().readReaderStream(reader);
  options.signal?.throwIfAborted();
  if (
    !tag ||
    !tag.head.valid ||
    tag.start !== 0 ||
    tag.head.size !== size ||
    tag.frames.length > 1024 ||
    tag.frames.length === 0
  )
    invalid("ambiguous ID3 layout");
  if (
    tag.frames.some(
      (frame) =>
        frame.size <= 0 ||
        Object.values(frame.statusFlags).some(Boolean) ||
        Object.values(frame.formatFlags).some(Boolean)
    )
  )
    invalid("unsupported ID3 frame flags or empty frame");
  const paddingBytes =
    size - tag.frames.reduce((bytes, frame) => bytes + 10 + frame.data.length, 0);
  if (paddingBytes < 0 || !(await serialize(tag.frames, tag.head, paddingBytes)).equals(tagBytes))
    invalid("noncanonical framing or unexplained padding");
  const tags: Mp3PreservationEvidence["tags"] = {
    title: null,
    album: null,
    discNumber: null,
    trackNumber: null,
  };
  for (const [key, id] of Object.entries(fields)) {
    const matches = tag.frames.filter((frame) => frame.id === id);
    if (matches.length > 1) continue;
    if (matches.length) {
      const parsed = await readID3v2Frame(matches[0]!, tag.head);
      const value = (parsed.value as { text?: unknown }).text;
      if (
        parsed.invalid ||
        typeof value !== "string" ||
        value.length > 1000 ||
        /[\u0000-\u001f\u007f-\u009f]/.test(value)
      )
        invalid("unsupported reviewed text frame");
      tags[key as keyof typeof fields] = value;
    }
  }
  const numberingTotals: Mp3PreservationEvidence["numberingTotals"] = {
    discNumber: [],
    trackNumber: [],
  };
  const albumFrames = tag.frames.filter(frame => frame.id === albumArtistFrame);
  let albumArtist: Mp3PreservationEvidence["albumArtist"] = { status: albumFrames.length ? "ambiguous" : "absent", value: null };
  if (albumFrames.length === 1) {
    try {
      const parsed = await readID3v2Frame(albumFrames[0]!,tag.head);
      const value = (parsed.value as {text?:unknown}).text;
      if (!parsed.invalid && typeof value === "string" && value.length <= 1000 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)) albumArtist = {status:"recorded",value};
    } catch { /* An unmanaged frame remains byte-retained; it never grants a managed rewrite. */ }
  }
  for (const frame of tag.frames.filter((candidate) => candidate.id === "TXXX")) {
    const parsed = await readID3v2Frame(frame, tag.head);
    const value = parsed.value as { id?: unknown; text?: unknown };
    if (parsed.invalid || typeof value.id !== "string" || typeof value.text !== "string")
      invalid("unreadable custom tag requires review");
    const name = value.id.toUpperCase().replace(/[_ -]/g, "");
    if (["ALBUMARTIST","ALBUMARTISTS","BAND"].includes(name)) albumArtist = {status:"ambiguous",value:null};
    if (["TITLE", "ALBUM", "DISC", "DISCNUMBER", "TRACK", "TRACKNUMBER"].includes(name))
      invalid("custom reviewed tag aliases require review");
    if (["DISCTOTAL", "TOTALDISCS"].includes(name)) numberingTotals.discNumber.push(value.text);
    if (["TRACKTOTAL", "TOTALTRACKS"].includes(name)) numberingTotals.trackNumber.push(value.text);
  }
  if (
    identity.sizeBytes >= 128 &&
    (await exactly(handle, identity.sizeBytes - 128, 3, options.signal)).toString("ascii") === "TAG"
  )
    invalid("ID3v1 metadata requires separate review");
  const prefix = await exactly(handle, size + 10, 4, options.signal);
  if (prefix[0] !== 255 || (prefix[1]! & 0xe0) !== 0xe0) invalid("missing MPEG payload");
  const full = createHash("sha256").update(tagBytes),
    payload = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (let position = size + 10; position < identity.sizeBytes;) {
    options.signal?.throwIfAborted();
    const read = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, identity.sizeBytes - position),
      position
    );
    if (!read.bytesRead) invalid("unexpected payload EOF");
    const bytes = buffer.subarray(0, read.bytesRead);
    full.update(bytes);
    payload.update(bytes);
    position += read.bytesRead;
  }
  const after = await handle.stat({ bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.nlink !== after.nlink ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    invalid("content changed during inspection");
  options.signal?.throwIfAborted();
  return {
    identity,
    sha256: full.digest("hex"),
    mtimeNs: String(before.mtimeNs),
    ctimeNs: String(before.ctimeNs),
    payload: {
      offset: size + 10,
      bytes: identity.sizeBytes - size - 10,
      sha256: payload.digest("hex"),
    },
    header: tag.head,
    frames: tag.frames,
    retainedFrames: tag.frames
      .filter((frame) => !selected.has(frame.id))
      .map((frame) => ({ id: frame.id, bytes: frame.size, sha256: digest(frame.data) })),
    tags,
    paddingBytes,
    numberingTotals,
    albumArtist,
  };
}
export async function readMp3Preservation(
  filePath: string,
  options: { expected?: SourceObjectIdentity; signal?: AbortSignal } = {}
) {
  const initial = await lstatSourceIdentity(filePath);
  if (initial.type !== "file" || (options.expected && !sameSourceObject(initial, options.expected)))
    invalid("path differs from reviewed file");
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const result = await readMp3PreservationHandle(handle, { ...options, expected: initial });
    if (!sameSourceObject(result.identity, await lstatSourceIdentity(filePath)))
      invalid("path changed during inspection");
    return result;
  } finally {
    await handle.close();
  }
}
function reviewedValues(source: Mp3PreservationEvidence, tags: FlacReviewedTags) {
  if (!tags.title || !tags.album || tags.discNumber === undefined || tags.trackNumber === undefined) invalid("all four core tags require explicit review");
  if (Object.keys(tags).some((key) => !(key in fields) && key !== "albumArtist"))
    invalid("the MP3 writer manages title, album, disc, track and explicit album artist only");
  if (tags.albumArtist !== undefined && source.albumArtist.status === "ambiguous") invalid("ambiguous album artist frame or aliases");
  flacReviewedTagEntries(tags);
  const result = {
    ...tags,
    discNumber: String(tags.discNumber),
    trackNumber: String(tags.trackNumber),
  };
  for (const [key, id] of Object.entries(fields)) {
    const matches = source.frames.filter((frame) => frame.id === id);
    if (matches.length > 1) invalid("ambiguous reviewed frames");
    if (key === "discNumber" || key === "trackNumber") {
      const totals = source.numberingTotals[key];
      if (
        totals.length > 1 ||
        totals.some((total) => !/^\d{1,5}$/.test(total) || Number(total) < tags[key])
      )
        invalid("ambiguous or insufficient separate numbering total");
      const previous = source.tags[key];
      if (previous !== null) {
        const number = /^(\d{1,5})(\/\d{1,5})?$/.exec(previous);
        if (!number || Number(number[1]) < 1) invalid("ambiguous numbering totals");
        if (totals.length && Number(number[1]) > Number(totals[0]))
          invalid("original number exceeds separate total");
        if (number[2]) {
          const total = Number(number[2].slice(1));
          if (
            total < tags[key] ||
            total < Number(number[1]) ||
            (totals.length && total !== Number(totals[0]))
          )
            invalid("reviewed number exceeds retained total");
          result[key] += number[2];
        }
      }
    }
  }
  return result;
}
export async function planMp3TagEdit(source: Mp3PreservationEvidence, tags: FlacReviewedTags) {
  const values = reviewedValues(source, tags);
  const managed = tags.albumArtist === undefined ? fields : { ...fields, albumArtist: albumArtistFrame };
  const selected = new Set<string>(Object.values(managed));
  const replacement = await writeRawFrames(
    Object.entries(managed).map(([key, id]): IID3V2.Frame => ({
      id,
      value: { text: String(values[key as keyof typeof values]) } as IID3V2.FrameValue.Text,
    })),
    source.header
  );
  const frames = [...source.frames.filter((frame) => !selected.has(frame.id)), ...replacement];
  const padding =
    source.payload.offset - 10 - frames.reduce((bytes, frame) => bytes + 10 + frame.size, 0);
  if (padding < 0) invalid("insufficient existing padding");
  return { tagBytes: await serialize(frames, source.header, padding), values };
}
export function assertMp3TagsPreserved(
  source: Mp3PreservationEvidence,
  derived: Mp3PreservationEvidence,
  tags: FlacReviewedTags
) {
  const values = reviewedValues(source, tags);
  const retained = (evidence:Mp3PreservationEvidence) => tags.albumArtist === undefined ? evidence.retainedFrames : evidence.retainedFrames.filter(frame => frame.id !== albumArtistFrame);
  if (
    source.identity.sizeBytes !== derived.identity.sizeBytes ||
    JSON.stringify(source.payload) !== JSON.stringify(derived.payload)
  )
    invalid("encoded payload or offset changed");
  if (
    source.header.ver !== derived.header.ver ||
    JSON.stringify(retained(source)) !== JSON.stringify(retained(derived))
  )
    invalid("retained ID3 frames changed");
  for (const [key, id] of Object.entries(fields))
    if (
      derived.frames.filter((frame) => frame.id === id).length !== 1 ||
      derived.tags[key as keyof typeof fields] !== String(values[key as keyof typeof values])
    )
      invalid("reviewed tags differ");
  if (tags.albumArtist !== undefined && (derived.frames.filter(frame => frame.id === albumArtistFrame).length !== 1 || derived.albumArtist.status !== "recorded" || derived.albumArtist.value !== tags.albumArtist)) invalid("reviewed album artist differs");
}
