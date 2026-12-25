import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, lstat, type FileHandle } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";

export type AudioPreviewTarget =
  | { kind: "audiobook"; editionId: string; representationId: string }
  | { kind: "podcast"; showId: string; episodeId: string };
type PreviewRuntime = {
  workbench: Pick<Runtime["workbench"], "roots">;
  governor: Pick<Runtime["governor"], "admit">;
};
type Demuxer = "mp3" | "mov" | "flac" | "ogg" | "wav" | "aac";
export const AUDIO_PREVIEW_SECONDS = 30;
const RATE = 48000,
  CHANNELS = 2,
  BLOCK = 4,
  MAX_PCM = RATE * CHANNELS * 2 * AUDIO_PREVIEW_SECONDS;
let active = false;
function unavailable(
  message = "A bounded audio preview is unavailable for this source.",
  status = 409
): never {
  throw new AppError(
    status === 503 ? ErrorCode.EFFECT_DENIED : ErrorCode.CONFLICT,
    message,
    status
  );
}
const bounded = (db: Db, column: string, max: number) => {
  const ref = sql.ref(column),
    size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${size} <= ${max} then ${ref} else null end`;
};
async function snapshot(db: Db, target: AudioPreviewTarget) {
  let fileId: string | null = null,
    owner: unknown;
  if (target.kind === "audiobook") {
    const rep = await db
      .selectFrom("audiobook_representations")
      .select(["id", "edition_identity_id", "status", "kind", "part_count"])
      .where("id", "=", target.representationId)
      .where("edition_identity_id", "=", target.editionId)
      .executeTakeFirst();
    if (!rep) throw new AppError(ErrorCode.NOT_FOUND, "Audiobook representation not found", 404);
    const parts = await db
      .selectFrom("audiobook_parts")
      .select(["id", "file_asset_id", "status", "disc_number", "part_number"])
      .where("representation_id", "=", rep.id)
      .orderBy(sql`coalesce(disc_number,1)`)
      .orderBy("part_number")
      .orderBy("id")
      .limit(2)
      .execute();
    const first = parts[0];
    if (
      rep.status !== "filled" ||
      !["single-file", "multi-file"].includes(rep.kind) ||
      (rep.kind === "single-file" && parts.length !== 1) ||
      rep.part_count < 1 ||
      !first ||
      first.status !== "present" ||
      first.part_number !== 1 ||
      (first.disc_number ?? 1) !== 1 ||
      (parts[1] &&
        parts[1].part_number === first.part_number &&
        (parts[1].disc_number ?? 1) === (first.disc_number ?? 1))
    )
      unavailable("The current opening part needs review before preview.");
    fileId = first.file_asset_id;
    owner = { rep, part: first };
  } else {
    const episode = await db
      .selectFrom("podcast_episodes")
      .select(["identity_id", "show_identity_id", "file_asset_id"])
      .where("identity_id", "=", target.episodeId)
      .where("show_identity_id", "=", target.showId)
      .executeTakeFirst();
    if (!episode) throw new AppError(ErrorCode.NOT_FOUND, "Podcast episode not found", 404);
    fileId = episode.file_asset_id;
    owner = episode;
  }
  if (!fileId) unavailable("Download a local audio file before previewing it.");
  const file = await db
    .selectFrom("file_assets")
    .select([
      "id",
      "device_id",
      "inode",
      "size_bytes",
      "mtime",
      "missing_since",
      "post_processing_until",
      bounded(db, "path", 8192).as("path"),
      bounded(db, "media_info", 65536).as("mediaInfo"),
    ])
    .where("id", "=", fileId)
    .executeTakeFirst();
  if (
    !file ||
    !file.path ||
    !file.device_id ||
    !file.inode ||
    !file.mtime ||
    !Number.isSafeInteger(Number(file.size_bytes)) ||
    Number(file.size_bytes) < 1 ||
    file.missing_since !== null ||
    (file.post_processing_until &&
      (!Number.isFinite(Date.parse(file.post_processing_until)) ||
        file.post_processing_until > nowIso()))
  )
    unavailable("Current local file identity is unavailable or held for processing.");
  return { owner, file };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
type Physical = {
  deviceId: string;
  inode: string;
  sizeBytes: number;
  mtimeNs: string;
  ctimeNs: string;
  linkCount: number;
};
async function physical(file: FileHandle): Promise<Physical> {
  const stat = await file.stat({ bigint: true });
  if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size))) unavailable();
  return {
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    linkCount: Number(stat.nlink),
  };
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function material(value: Snapshot) {
  const { mediaInfo: _info, ...file } = value.file;
  return { owner: value.owner, file };
}
async function prove(
  db: Db,
  state: Snapshot,
  domain: "audiobook" | "podcast",
  roots: RegisteredRoot[],
  actual: Physical
) {
  const file = state.file;
  if (
    actual.deviceId !== file.device_id ||
    actual.inode !== file.inode ||
    actual.sizeBytes !== Number(file.size_bytes) ||
    new Date(Number(BigInt(actual.mtimeNs) / 1000000n)).toISOString() !== file.mtime
  )
    unavailable("The source file identity changed.");
  const source = await containPath(
    file.path!,
    roots.filter((root) => root.kind === "library" && root.domain === domain)
  ).catch(() => null);
  if (!source) unavailable("The source is outside its current registered library.");
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select(["c.path", "p.device_id", "p.inode", "p.size_bytes"])
    .where("c.owner_kind", "=", "library")
    .where("c.owner_ref", "=", file.id)
    .where("c.active", "=", 1)
    .limit(2)
    .execute();
  if (
    claims.length !== 1 ||
    claims[0]!.path !== file.path ||
    claims[0]!.device_id !== actual.deviceId ||
    claims[0]!.inode !== actual.inode ||
    Number(claims[0]!.size_bytes) !== actual.sizeBytes
  )
    unavailable("Current library ownership is unverified.");
  const aliases = await db
    .selectFrom("file_assets")
    .select(["id", bounded(db, "path", 8192).as("path")])
    .where("device_id", "=", actual.deviceId)
    .where("inode", "=", actual.inode)
    .limit(101)
    .execute();
  if (!aliases.length || aliases.length > 100 || aliases.some((alias) => !alias.path))
    unavailable("Physical aliases exceed the safe preview scope.");
  if (
    await db
      .selectFrom("adult_scenes")
      .select("file_asset_id")
      .where(
        "file_asset_id",
        "in",
        aliases.map((alias) => alias.id)
      )
      .limit(1)
      .executeTakeFirst()
  )
    unavailable("This source has a private media binding.");
  for (const root of roots.filter((root) => root.domain === "adult")) {
    const privatePath = await realPathAllowingMissing(root.path);
    for (const alias of aliases)
      if (isWithin(privatePath, await realPathAllowingMissing(alias.path!)))
        unavailable("This source has a private library alias.");
  }
  const pathStat = await lstat(file.path!, { bigint: true });
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    String(pathStat.dev) !== actual.deviceId ||
    String(pathStat.ino) !== actual.inode ||
    String(pathStat.mtimeNs) !== actual.mtimeNs ||
    String(pathStat.ctimeNs) !== actual.ctimeNs ||
    Number(pathStat.size) !== actual.sizeBytes
  )
    unavailable("The source path or bytes changed.");
}
export async function audioPreviewDemuxer(source: FileHandle): Promise<Demuxer> {
  const bytes = Buffer.alloc(16);
  const read = await source.read(bytes, 0, bytes.length, 0);
  const head = bytes.subarray(0, read.bytesRead);
  if (
    head.toString("ascii", 0, 3) === "ID3" ||
    (head.length >= 2 && head[0] === 255 && (head[1]! & 224) === 224 && (head[1]! & 6) !== 0)
  )
    return "mp3";
  if (head.toString("ascii", 4, 8) === "ftyp") return "mov";
  if (head.toString("ascii", 0, 4) === "fLaC") return "flac";
  if (head.toString("ascii", 0, 4) === "OggS") return "ogg";
  if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE")
    return "wav";
  if (head.length >= 2 && head[0] === 255 && (head[1]! & 246) === 240) return "aac";
  return unavailable("The source is not a supported standalone audio container.", 415);
}
/** Fixed native protocol/demuxer scope. MOV drefs default to 0 in pinned FFmpeg 5.1.9; set 0 explicitly.
 * https://github.com/FFmpeg/FFmpeg/blob/n5.1.9/libavformat/mov.c#L8507 */
export function audioPreviewCommand(input: string, protocol: "file" | "fd", demuxer: Demuxer) {
  return [
    "-v",
    "error",
    "-nostdin",
    "-max_alloc",
    "67108864",
    "-threads",
    "1",
    "-filter_threads",
    "1",
    "-protocol_whitelist",
    `${protocol},pipe`,
    "-format_whitelist",
    demuxer,
    "-probesize",
    "1048576",
    "-analyzeduration",
    "1000000",
    "-f",
    demuxer,
    ...(demuxer === "mov" ? ["-enable_drefs", "0"] : []),
    ...(protocol === "fd" ? ["-fd", "3"] : []),
    "-i",
    input,
    "-map",
    "0:a:0",
    "-t",
    "30",
    "-vn",
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    "-f",
    "s16le",
    "pipe:1",
  ];
}
export type AudioPreviewRunner = (
  source: FileHandle,
  demuxer: Demuxer,
  signal: AbortSignal
) => Promise<Buffer>;
// Reserve the WAV prefix while joining ffmpeg output so the response owns one buffer.
const nativeWav: AudioPreviewRunner = async (source, demuxer, signal) => {
  signal.throwIfAborted();
  if (process.platform !== "linux")
    unavailable("Native descriptor-bound audio preview requires the supported Linux runtime.", 503);
  const command = audioPreviewCommand(`/proc/${process.pid}/fd/${source.fd}`, "file", demuxer);
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn("ffmpeg", command, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let size = 0,
      failed = false;
    const chunks: Buffer[] = [Buffer.alloc(44)];
    const stop = () => {
      failed = true;
      child.kill("SIGKILL");
    };
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, 15000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PCM) {
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", () => undefined);
    child.once("error", () => {
      failed = true;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (failed || code !== 0 || signal.aborted)
        reject(
          new AppError(
            ErrorCode.CONFLICT,
            "The bounded native audio preview could not be verified.",
            503
          )
        );
      else resolve(Buffer.concat(chunks, 44 + size));
    });
  });
};
export const nativeAudioPreview: AudioPreviewRunner = async (source, demuxer, signal) =>
  (await nativeWav(source, demuxer, signal)).subarray(44);

export function audioPreviewWav(pcm: Buffer) {
  return finishWav(pcm);
}

function finishWav(pcm: Buffer, reserved?: Buffer) {
  if (!pcm.length || pcm.length > MAX_PCM || pcm.length % BLOCK)
    unavailable("The decoded preview exceeded its sample budget.", 503);
  const header = reserved ?? Buffer.alloc(44 + pcm.length);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * BLOCK, 28);
  header.writeUInt16LE(BLOCK, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  if (!reserved) pcm.copy(header, 44);
  return header;
}
function measuredDuration(state: Snapshot, actual: Physical): number | null {
  try {
    const parsed: unknown = JSON.parse(state.file.mediaInfo ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const info = parsed as Record<string, unknown>,
      source = info.sourceIdentity;
    if (!source || typeof source !== "object" || Array.isArray(source)) return null;
    const known = source as Record<string, unknown>;
    return known.deviceId === actual.deviceId &&
      known.inode === actual.inode &&
      known.sizeBytes === actual.sizeBytes &&
      known.mtimeNs === actual.mtimeNs &&
      known.ctimeNs === actual.ctimeNs &&
      typeof info.durationSeconds === "number" &&
      Number.isFinite(info.durationSeconds) &&
      info.durationSeconds >= 0
      ? info.durationSeconds
      : null;
  } catch {
    return null;
  }
}
/** Transient managed inspection only: admission is not a durable worker lease and no media is written. */
export async function renderAudioPreview(
  db: Db,
  runtime: PreviewRuntime,
  target: AudioPreviewTarget,
  readScope: () => Promise<{ key: string }>,
  signal: AbortSignal,
  runner: AudioPreviewRunner = nativeAudioPreview
) {
  const scope = await readScope();
  signal.throwIfAborted();
  if (active) unavailable("Another audio preview is active; try again shortly.", 503);
  active = true;
  let source: FileHandle | undefined;
  try {
    const admission = await runtime.governor.admit({
      type: "media.audio-preview",
      workload: "interactive",
      payload: "{}",
      queued_at: nowIso(),
    });
    if (!admission.admit) unavailable("Audio preview waits for current resource capacity.", 503);
    const roots = runtime.workbench.roots(),
      rootsRevision = JSON.stringify(roots),
      state = await snapshot(db, target);
    await containPath(
      state.file.path!,
      roots.filter((root) => root.kind === "library" && root.domain === target.kind)
    ).catch(() => unavailable("The source is outside its current registered library."));
    source = await open(state.file.path!, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() =>
      unavailable("The current source file could not be opened safely.")
    );
    const before = await physical(source);
    await prove(db, state, target.kind, roots, before);
    signal.throwIfAborted();
    const demuxer = await audioPreviewDemuxer(source),
      reserved = runner === nativeAudioPreview ? await nativeWav(source, demuxer, signal) : undefined,
      pcm = reserved ? reserved.subarray(44) : await runner(source, demuxer, signal);
    signal.throwIfAborted();
    if (
      !equal(before, await physical(source)) ||
      rootsRevision !== JSON.stringify(runtime.workbench.roots())
    )
      unavailable("Preview source or registered scope changed.");
    const current = await snapshot(db, target);
    if (!equal(material(state), material(current)))
      unavailable("The current media attachment changed during preview.");
    await prove(db, current, target.kind, roots, before);
    if ((await readScope()).key !== scope.key)
      throw new AppError(ErrorCode.FORBIDDEN, "Current preview authority changed", 403);
    if (rootsRevision !== JSON.stringify(runtime.workbench.roots()))
      unavailable("Registered preview scope changed.");
    signal.throwIfAborted();
    return {
      body: finishWav(pcm, reserved),
      durationSeconds: pcm.length / (RATE * BLOCK),
      sourceDurationSeconds: measuredDuration(current, before),
    };
  } finally {
    try {
      await source?.close();
    } finally {
      active = false;
    }
  }
}
