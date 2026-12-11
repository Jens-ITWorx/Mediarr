import { lstat } from "node:fs/promises";
import { sql, type Db } from "@mediarr/database";
import { containPath, containWritablePath, type RegisteredRoot } from "@mediarr/workbench";

export type WorkbenchTargetState = "present" | "absent" | "unknown";
export type WorkbenchTargetDisposition = "conflict" | "available" | "unknown";
export interface WorkbenchTargetFileEvidence {
  id: string;
  state: "present";
  path: string;
  sizeBytes: number;
  importQuality: string | null;
  mediaInfo: Record<string, unknown> | null;
  metadataState: "measured" | "unknown";
}
export interface WorkbenchTargetEvidence {
  state: WorkbenchTargetState;
  disposition: WorkbenchTargetDisposition;
  reason: "target-present" | "target-absent" | "filled-slot" | "containment-or-io-unknown";
  target: {
    path: string;
    rootId: string | null;
    relativePath: string | null;
    sizeBytes: number | null;
  };
  currentFiles: WorkbenchTargetFileEvidence[];
  currentFilesComplete: boolean;
  fingerprint: string;
  sourceVersion: string;
}
export class WorkbenchTargetEvidenceError extends Error {
  constructor(readonly code: "TARGET_NOT_ALLOWED" | "EVIDENCE_UNAVAILABLE") {
    super(
      code === "TARGET_NOT_ALLOWED"
        ? "Target is outside an allowed writable library root."
        : "Target evidence is unavailable."
    );
    this.name = "WorkbenchTargetEvidenceError";
  }
}
const safeMediaInfo = (value: string | null): Record<string, unknown> | null => {
  if (!value || value.length > 262144) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};
const safeQuality = (value: string | null) => (value && value.length <= 80 ? value : null);
const errCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const asSize = (n: number | string | bigint): number | null => {
  const v = Number(n);
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
};
const fingerprint = (value: unknown) => JSON.stringify(value);

/** Read-only filesystem and persisted-slot evidence. This function grants no import authority. */
export async function readWorkbenchTargetEvidence(
  db: Db,
  roots: readonly RegisteredRoot[],
  targetPath: string,
  representationTarget?: string | null,
  allowedRoots?: readonly RegisteredRoot[]
): Promise<WorkbenchTargetEvidence> {
  const eligible = (allowedRoots ?? roots).filter(
    (r) => r.writable && r.kind === "library" && r.domain?.toLowerCase() !== "adult"
  );
  let contained;
  try {
    contained = await containWritablePath(targetPath, [...eligible]);
  } catch {
    throw new WorkbenchTargetEvidenceError("TARGET_NOT_ALLOWED");
  }
  let state: WorkbenchTargetState = "unknown",
    liveSize: number | null = null;
  let live: { dev: string; ino: string; size: number; mtime: string } | null = null;
  try {
    const s = await lstat(contained.absolutePath, { bigint: true });
    if (s.isSymbolicLink() || !s.isFile()) throw new Error("not-regular-file");
    // Resolve again after lstat so a swapped link cannot turn a contained target into an escape.
    const verified = await containWritablePath(contained.absolutePath, [...eligible]);
    if (verified.root.id !== contained.root.id || verified.realPath !== contained.realPath)
      throw new Error("target-changed");
    liveSize = asSize(s.size);
    if (liveSize === null) throw new Error("unsafe-size");
    state = "present";
    live = {
      dev: s.dev.toString(),
      ino: s.ino.toString(),
      size: Number(s.size),
      mtime: s.mtimeNs.toString(),
    };
  } catch (error) {
    if (errCode(error) === "ENOENT") state = "absent";
    else if (errCode(error) === "EACCES" || errCode(error) === "EPERM") state = "unknown";
    else if (
      (error as Error)?.message === "not-regular-file" ||
      (error as Error)?.message === "target-changed"
    )
      state = "unknown";
    else if (errCode(error)) state = "unknown";
    else state = "unknown";
  }

  let currentFiles: WorkbenchTargetFileEvidence[] = [];
  let currentFilesComplete = true;
  const columns = [
    "f.id",
    "f.path",
    "f.size_bytes",
    "f.mtime",
    "f.device_id",
    "f.inode",
    "f.import_quality",
    "f.media_info",
    "f.missing_since",
  ] as const;
  const hidden =
    sql<number>`case when exists(select 1 from adult_scenes hidden where hidden.file_asset_id=f.id) then 1 else 0 end`.as(
      "hidden"
    );
  const atPath = await db
    .selectFrom("file_assets as f")
    .select(columns)
    .select(hidden)
    .where("f.path", "=", contained.absolutePath)
    .limit(1)
    .execute();
  const rows = [...atPath];
  let concealed = atPath.some((row) => Number(row.hidden) === 1);
  if (live && !concealed) concealed = Boolean(await db.selectFrom("file_assets as private_file")
    .innerJoin("adult_scenes as hidden_scene","hidden_scene.file_asset_id","private_file.id")
    .select("private_file.id").where("private_file.device_id","=",live.dev).where("private_file.inode","=",live.ino).limit(1).executeTakeFirst());
  if (representationTarget) {
    const marker = /^movie-slot:([^:]{1,200}):([\w.-]{1,64})$/.exec(representationTarget);
    const episodeMarker = /^episode-slot:([^:]{1,200}):([\w.-]{1,64})$/.exec(representationTarget);
    if (marker || /^[a-f0-9-]{36}$/i.test(representationTarget)) {
      let query = db
        .selectFrom("movie_representations as r")
        .innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .innerJoin("movie_representation_files as rf", "rf.representation_id", "r.id")
        .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
        .select(columns)
        .select(hidden);
      query = marker
        ? query.where("e.movie_identity_id", "=", marker[1]!).where("r.slot_key", "=", marker[2]!)
        : query.where("r.id", "=", representationTarget);
      const slotRows = await query.limit(21).execute();
      currentFilesComplete = slotRows.length <= 20;
      concealed ||= slotRows.some((row) => Number(row.hidden) === 1);
      for (const row of slotRows.slice(0, 20))
        if (!rows.some((other) => other.id === row.id)) rows.push(row);
    } else if (episodeMarker) {
      const slotRows = await db.selectFrom("episode_representations as r")
        .innerJoin("episode_representation_files as rf","rf.representation_id","r.id")
        .innerJoin("file_assets as f","f.id","rf.file_asset_id").select(columns).select(hidden)
        .where("r.episode_identity_id","=",episodeMarker[1]!).where("r.slot_key","=",episodeMarker[2]!).limit(21).execute();
      currentFilesComplete = slotRows.length <= 20;
      concealed ||= slotRows.some(row=>Number(row.hidden)===1);
      for(const row of slotRows.slice(0,20))if(!rows.some(other=>other.id===row.id))rows.push(row);
    } else currentFilesComplete = false;
  }
  currentFilesComplete &&= rows.length <= 20;
  for (const row of rows.slice(0, 20)) {
    if (Number(row.hidden) === 1) {
      currentFilesComplete = false;
      continue;
    }
    let proven = false;
    try {
      const filePath = await containPath(row.path, [...eligible]);
      const observed = await lstat(filePath.absolutePath, { bigint: true });
      const after = await containPath(row.path, [...eligible]);
      if (observed.isSymbolicLink() || !observed.isFile() || after.realPath !== filePath.realPath) {
        currentFilesComplete = false;
        continue;
      }
      const expected = asSize(row.size_bytes);
      if (
        row.missing_since !== null ||
        expected === null ||
        expected !== Number(observed.size) ||
        row.device_id !== observed.dev.toString() ||
        row.inode !== observed.ino.toString() ||
        !row.mtime ||
        Date.parse(row.mtime) !== Number(observed.mtimeMs)
      ) {
        currentFilesComplete = false;
        continue;
      }
      currentFiles.push({
        id: row.id,
        state: "present",
        path: filePath.relativePath,
        sizeBytes: Number(observed.size),
        importQuality: safeQuality(row.import_quality),
        mediaInfo: safeMediaInfo(row.media_info),
        metadataState: "measured",
      });
      proven = true;
    } catch {
      /* Unavailable/uncontained observations never become invented empty files. */
    }
    if (!proven) currentFilesComplete = false;
  }
  if (concealed) {
    state = "unknown";
    liveSize = null;
    live = null;
    currentFiles = [];
    currentFilesComplete = false;
  }

  // Database hydration may take time. Refuse a presence/absence claim if the path changed in it.
  if (state === "present" && live) {
    try {
      const s = await lstat(contained.absolutePath, { bigint: true });
      if (
        !s.isFile() ||
        s.isSymbolicLink() ||
        s.dev.toString() !== live.dev ||
        s.ino.toString() !== live.ino ||
        Number(s.size) !== live.size ||
        s.mtimeNs.toString() !== live.mtime
      ) {
        state = "unknown";
        liveSize = null;
        live = null;
        currentFiles = [];
      }
    } catch {
      state = "unknown";
      liveSize = null;
      live = null;
      currentFiles = [];
    }
  } else if (state === "absent") {
    try {
      await lstat(contained.absolutePath);
      state = "unknown";
    } catch (error) {
      if (errCode(error) !== "ENOENT") state = "unknown";
    }
  }

  // Do not turn stale metadata into a claim about a file at the proposed path.
  const disposition: WorkbenchTargetDisposition =
    state === "present" || currentFiles.length > 0
      ? "conflict"
      : state === "absent" && currentFilesComplete
        ? "available"
        : "unknown";
  const sourceVersion = live ? `${live.dev}:${live.ino}:${live.size}:${live.mtime}` : state;
  return {
    state,
    disposition,
    reason:
      state === "present"
        ? "target-present"
        : currentFiles.length > 0
          ? "filled-slot"
          : state === "absent"
            ? "target-absent"
            : "containment-or-io-unknown",
    target: {
      path: contained.relativePath,
      rootId: contained.root.id,
      relativePath: contained.relativePath,
      sizeBytes: liveSize,
    },
    currentFiles,
    currentFilesComplete,
    fingerprint: fingerprint([
      contained.root.id,
      contained.relativePath,
      state,
      sourceVersion,
      currentFiles.map((f) => [f.id, f.path, f.sizeBytes, f.importQuality]),
    ]),
    sourceVersion,
  };
}
