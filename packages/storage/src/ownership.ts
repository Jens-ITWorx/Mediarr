import {
  boundedMusicRenameText,
  parseMusicRenditionRenameEvidence,
  parseMusicRenditionRenameBindings,
  readMusicRenditionRenameJournal,
} from "./music-rename-proof.js";
import { nativeHardlinks } from "./nativeMedia.js";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { isMediarrInternalEntryName } from "./internal-entries.js";
import path from "node:path";
import type { Db, OwnershipClassification, OwnershipOwnerKind } from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import { z } from "zod";
import { partialPathFor, statIdentity, type StatIdentity } from "./fsops.js";

const ownedStageIdentity = z
  .object({
    deviceId: z.string().regex(/^\d{1,64}$/),
    inode: z.string().regex(/^\d{1,64}$/),
    type: z.literal("file"),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    linkCount: z.literal(1),
  })
  .strict();

/** Read-only hold: malformed or incomplete global artifact evidence never authorizes removal. */
export async function hasActiveStagedDerivationClaim(
  db: Db,
  input: {
    fileAssetId?: string;
    path?: string;
    identity?: Pick<StatIdentity, "deviceId" | "inode">;
  },
  options: { exceptDerivationId?: string } = {}
): Promise<boolean> {
  if (options.exceptDerivationId !== undefined &&
    (!options.exceptDerivationId.length || options.exceptDerivationId.length > 256)) return true;
  const bounds = [
    ["d.active_source_file_asset_id", 36],
    ["f.path", 8192],
    ["f.device_id", 64],
    ["f.inode", 64],
    ["d.stage_path", 8192],
    ["d.target_path", 8192],
    ["d.created_identity", 1024],
  ] as const;
  const within = sql<boolean>`(${sql.join(
    bounds.map(([column, limit]) => {
      const cell = sql.ref(column);
      return isPostgresDb(db)
        ? sql<boolean>`octet_length(coalesce(${cell}, '')) <= ${limit}`
        : sql<boolean>`length(cast(coalesce(${cell}, '') as blob)) <= ${limit}`;
    }),
    sql` and `
  )})`;
  const bounded = (column: string) =>
    sql<string | null>`case when ${within} then ${sql.ref(column)} else null end`;
  let query = db
    .selectFrom("staged_derivations as d")
    .leftJoin("file_assets as f", "f.id", "d.active_source_file_asset_id")
    .select([
      bounded("d.active_source_file_asset_id").as("source_id"),
      bounded("f.path").as("source_path"),
      bounded("f.device_id").as("source_device"),
      bounded("f.inode").as("source_inode"),
      bounded("d.stage_path").as("stage_path"),
      bounded("d.target_path").as("target_path"),
      bounded("d.created_identity").as("created_identity"),
      sql<number>`case when ${within} then 1 else 0 end`.as("evidence_valid"),
    ])
    .where((eb) => eb.or([
      eb("d.active_source_file_asset_id", "is not", null),
      eb.and([
        eb("d.phase", "=", "cancelled"),
        eb("d.created_identity", "is not", null),
        eb("d.retirement_evidence", "is", null),
      ]),
    ]))
    .orderBy("d.id")
    .limit(129);
  if (options.exceptDerivationId !== undefined) query = query.where("d.id", "!=", options.exceptDerivationId);
  const rows = await query.execute();
  if (rows.length > 128) return true;
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const candidatePath = input.path === undefined ? undefined : normalize(input.path);
  for (const row of rows) {
    if (
      row.evidence_valid !== 1 ||
      !row.source_id ||
      !row.source_path ||
      !row.source_device ||
      !/^\d{1,64}$/.test(row.source_device) ||
      !row.source_inode ||
      !/^\d{1,64}$/.test(row.source_inode) ||
      !row.stage_path ||
      !row.target_path ||
      [row.source_path, row.stage_path, row.target_path].some((value) =>
        /[\u0000-\u001f\u007f-\u009f]/.test(value)
      )
    )
      return true;
    if (
      input.fileAssetId === row.source_id ||
      (input.identity &&
        input.identity.deviceId === row.source_device &&
        input.identity.inode === row.source_inode) ||
      (candidatePath !== undefined &&
        [row.source_path, row.stage_path, partialPathFor(row.stage_path), row.target_path].some(
          (value) => normalize(value) === candidatePath
        ))
    )
      return true;
    if (row.created_identity !== null) {
      let value: unknown;
      try {
        value = JSON.parse(row.created_identity);
      } catch {
        return true;
      }
      const identity = ownedStageIdentity.safeParse(value);
      if (!identity.success) return true;
      if (
        input.identity &&
        input.identity.deviceId === identity.data.deviceId &&
        input.identity.inode === identity.data.inode
      )
        return true;
    }
  }
  // Historical private holds are indexed by candidate, not counted against the active-source cap.
  const bytes = (column: string) => {
    const cell = sql.ref(column);
    return isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(${cell}, ''))`
      : sql<number>`length(cast(coalesce(${cell}, '') as blob))`;
  };
  const malformed = sql<boolean>`d.phase <> 'cancelled' or d.active_source_file_asset_id is not null
    or d.retirement_evidence is null or ${bytes("d.retirement_evidence")} > 64000
    or ${bytes("h.path")} > 8192 or ${bytes("h.normalized_path")} > 8192
    or ${bytes("h.device_id")} > 64 or ${bytes("h.inode")} > 64
    or h.path = '' or h.normalized_path = ''`;
  const held = await db.selectFrom("staged_derivation_artifact_holds as h")
    .innerJoin("staged_derivations as d", "d.id", "h.derivation_id")
    .select("h.role")
    .where((eb) => eb.or([
      malformed,
      ...(candidatePath === undefined ? [] : [eb("h.normalized_path", "=", candidatePath)]),
      ...(input.identity === undefined ? [] : [eb.and([
        eb("h.device_id", "=", input.identity.deviceId),
        eb("h.inode", "=", input.identity.inode),
      ])]),
    ]))
    .limit(1).executeTakeFirst();
  return !!held;
}

/**
 * Torrent Data Ownership Graph (M29). Canonical PHYSICAL ownership model keyed by filesystem identity
 * (device + inode) — never name+size. It answers "who still needs these bytes?" so removing one owner
 * (a torrent, a cross-seeded torrent, a library file) can be PROVEN safe or unsafe before any byte is
 * touched. It plans deletion; it never deletes. Every destructive decision FAILS CLOSED when ownership
 * is uncertain (a path that no longer resolves to its recorded inode, a missing file, a copy where a
 * hardlink was intended).
 */

/**
 * An explicit, file-exact release of Music rendition ownership holds (ledger #279 / #42). It names
 * ONE `music_representation_release_grants` row and the ONE deletion plan it belongs to; only that
 * plan's journal passes it. It never releases staged-derivation holds.
 */
export interface MusicRepresentationRelease {
  grantId: string;
  planId: string;
}

const releaseIdentifier = z.string().uuid();
export function parseMusicRepresentationRelease(value: unknown): MusicRepresentationRelease {
  const parsed = z
    .object({ grantId: releaseIdentifier, planId: releaseIdentifier })
    .strict()
    .safeParse(value);
  if (!parsed.success) throw new Error("music rendition release requires review");
  return parsed.data;
}

export type ProtectedFileClaimInput = Parameters<typeof hasActiveStagedDerivationClaim>[1] & {
  representationRelease?: MusicRepresentationRelease | undefined;
  reviewedMusicRenditionRenamePlanId?: string | undefined;
};

/**
 * Prepared Music mappings are ownership holds, never permission for legacy mutations. With an
 * explicit `representationRelease`, exactly the mappings that release lists stay unheld, and only
 * while the grant is active, belongs to the named plan, and the mapping's current file row still has
 * the reviewed path, device, inode, size and mtime. Every other mapping, and every malformed one anywhere,
 * remains a hold.
 */
export async function hasMusicRepresentationClaim(
  db: Db,
  input: ProtectedFileClaimInput
): Promise<boolean> {
  const release = input.representationRelease
    ? parseMusicRepresentationRelease(input.representationRelease)
    : undefined;
  // This is relocation authority for one durable reviewed mapping, never a deletion release.
  let relocation:
    | {
        representationId: string;
        trackId: string;
        fileAssetId: string;
        path: string;
        device: string;
        inode: string;
        size: number;
        mtime: string;
      }
    | undefined;
  if (input.reviewedMusicRenditionRenamePlanId && /^rename-[a-f0-9]{64}$/.test(input.reviewedMusicRenditionRenamePlanId)) {
    try {
      const operation = await db
        .selectFrom("rename_operations")
        .select([
          boundedMusicRenameText(db, "file_asset_id", 36).as("file_asset_id"),
          boundedMusicRenameText(db, "resource_ref", 64).as("resource_ref"),
          boundedMusicRenameText(db, "payload", 128000).as("payload"),
        ])
        .where("status", "=", "executing")
        .where("plan_id", "=", input.reviewedMusicRenditionRenamePlanId)
        .executeTakeFirst();
      if (operation?.payload) {
        const proof = parseMusicRenditionRenameEvidence(operation.payload);
        const binding = parseMusicRenditionRenameBindings(proof.bindings);
        if (
          proof.plan.id === input.reviewedMusicRenditionRenamePlanId &&
          operation.file_asset_id === proof.fileAsset.id &&
          operation.resource_ref === proof.resourceRef
        ) {
          await readMusicRenditionRenameJournal(db, proof);
          relocation = {
            representationId: binding.ownership.representationId,
            trackId: binding.ownership.trackId,
            fileAssetId: proof.fileAsset.id,
            path: proof.fileAsset.path,
            device: proof.fileAsset.device_id,
            inode: proof.fileAsset.inode,
            size: proof.fileAsset.size_bytes,
            mtime: proof.fileAsset.mtime,
          };
        }
      }
    } catch {
      /* Unverifiable or revoked evidence leaves every claim held. */
    }
  }
  const malformedIdentity = isPostgresDb(db)
    ? sql<boolean>`f.device_id !~ '^[0-9]{1,64}$' or f.inode !~ '^[0-9]{1,64}$'`
    : sql<boolean>`f.device_id glob '*[^0-9]*' or f.inode glob '*[^0-9]*'
      or length(f.device_id) not between 1 and 64 or length(f.inode) not between 1 and 64`;
  const pathBytes = isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(f.path, ''))`
    : sql<number>`length(cast(coalesce(f.path, '') as blob))`;
  const controlRange = "[\u0001-\u001f\u007f-\u009f]";
  const malformedPath = isPostgresDb(db)
    ? sql<boolean>`f.path ~ ${controlRange}`
    : sql<boolean>`instr(f.path, char(0)) > 0 or f.path glob ${`*${controlRange}*`}`;
  const claim = await db.selectFrom("music_representation_files as m")
    .leftJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select("m.file_asset_id")
    .where((eb) => eb.or([
      sql<boolean>`f.id is null or f.device_id is null or f.inode is null
        or ${pathBytes} not between 1 and 8192 or (${malformedIdentity}) or (${malformedPath})`,
      ...(input.fileAssetId === undefined ? [] : [eb("m.file_asset_id", "=", input.fileAssetId)]),
      ...(input.path === undefined ? [] : [eb("f.path", "=", input.path)]),
        ...(input.identity === undefined
          ? []
          : [
              eb.and([
                eb("f.device_id", "=", input.identity.deviceId),
                eb("f.inode", "=", input.identity.inode),
              ]),
            ]),
      ])
    )
    .$if(relocation !== undefined, (query) =>
      query.where(
        (eb) =>
          sql<boolean>`not coalesce(${eb.and([
            eb("m.representation_id", "=", relocation!.representationId),
            eb("m.track_id", "=", relocation!.trackId),
            eb("m.file_asset_id", "=", relocation!.fileAssetId),
            eb("f.path", "=", relocation!.path),
            eb("f.device_id", "=", relocation!.device),
            eb("f.inode", "=", relocation!.inode),
            eb("f.size_bytes", "=", relocation!.size),
            eb("f.mtime", "=", relocation!.mtime),
          ])}, false)`
      )
    )
    .$if(release !== undefined, (query) =>
      query.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("music_representation_release_files as r")
        .innerJoin("music_representation_release_grants as g", "g.id", "r.grant_id")
        .select("r.grant_id")
        .where("g.id", "=", release!.grantId)
        .where("g.plan_id", "=", release!.planId)
        .where("g.status", "=", "active")
        .whereRef("g.representation_id", "=", "m.representation_id")
        .whereRef("r.representation_id", "=", "m.representation_id")
        .whereRef("r.track_id", "=", "m.track_id")
        .whereRef("r.file_asset_id", "=", "m.file_asset_id")
        .whereRef("r.path", "=", "f.path")
        .whereRef("r.device_id", "=", "f.device_id")
        .whereRef("r.inode", "=", "f.inode")
        .whereRef("r.size_bytes", "=", "f.size_bytes")
        .whereRef("r.mtime", "=", "f.mtime")
    ))))
    .limit(1).executeTakeFirst();
  return !!claim;
}

export async function hasProtectedFileClaim(
  db: Db,
  input: ProtectedFileClaimInput,
  options: Parameters<typeof hasActiveStagedDerivationClaim>[2] = {}
): Promise<boolean> {
  const { representationRelease, reviewedMusicRenditionRenamePlanId, ...base } = input;
  return (
    (await hasMusicRepresentationClaim(db, {
      ...base,
      representationRelease,
      reviewedMusicRenditionRenamePlanId,
    })) || (await hasActiveStagedDerivationClaim(db, base, options))
  );
}

export type StatRunner = (filePath: string) => Promise<StatIdentity>;

export interface SeedContract {
  minRatio?: number;
  minSeedTimeSeconds?: number;
  trackerRequired?: boolean;
}

export interface TorrentInfo {
  clientId: string;
  hash: string;
  name: string;
  savePath?: string | null;
  category?: string | null;
  tags?: string[];
  state?: string | null;
  progress?: number | null;
  tracker?: string | null;
  ratio?: number | null;
  seedTimeSeconds?: number | null;
  seedContract?: SeedContract | null;
  mediarrRef?: string | null;
  content: { relPath: string; absPath: string; sizeBytes: number }[];
}

export interface OwnerRef {
  ownerKind: OwnershipOwnerKind;
  ownerRef: string;
}

export interface DeletionPlanItem {
  physicalFileId: string;
  path: string;
  sizeBytes: number;
  otherOwners: OwnerRef[];
  removable: boolean;
  reason: string;
}

export interface DeletionPlan {
  requested: OwnerRef;
  items: DeletionPlanItem[];
  /** aggregate action across the requested owner's bytes */
  action:
    | "remove-registration-only"
    | "data-removable-after-contracts"
    | "blocked-ambiguous"
    | "nothing-owned";
  /** false whenever any ambiguity forces a fail-closed decision */
  safe: boolean;
  freedBytes: number;
  notes: string[];
}

export interface BrokenHardlinkCandidate {
  library: {
    path: string;
    physicalFileId: string;
    owner: OwnerRef;
  };
  torrent: {
    path: string;
    physicalFileId: string;
    owner: OwnerRef;
  };
  sizeBytes: number;
}

function sameStatIdentity(a: StatIdentity, b: StatIdentity): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.sizeBytes === b.sizeBytes &&
    a.linkCount === b.linkCount &&
    a.mtime === b.mtime
  );
}

/** A caller-supplied identity fence no longer describes the path being reconciled. */
export class OwnershipIdentityChangedError extends Error {
  constructor() {
    super("file identity changed while reconciling ownership");
    this.name = "OwnershipIdentityChangedError";
  }
}

export class OwnershipGraph {
  constructor(
    private readonly db: Db,
    private readonly stat: StatRunner = statIdentity
  ) {}

  /** Stat a path and upsert the physical file + an active ownership claim. Missing files return null. */
  async observeFile(
    filePath: string,
    owner: OwnerRef,
    expectedIdentity?: StatIdentity
  ): Promise<{ physicalFileId: string; missing: false } | { physicalFileId: null; missing: true }> {
    const id = await this.stat(filePath)
      .then((s) => s)
      .catch(() => null);
    if (expectedIdentity && (!id || !sameStatIdentity(id, expectedIdentity))) {
      throw new OwnershipIdentityChangedError();
    }
    if (!id) return { physicalFileId: null, missing: true };
    const now = nowIso();
    const existing = await this.db
      .selectFrom("physical_files")
      .select(["id"])
      .where("device_id", "=", id.deviceId)
      .where("inode", "=", id.inode)
      .executeTakeFirst();
    // A remount can hand the same filesystem a new device number (Unraid renumbers its shfs mounts on
    // every container recreate). The file itself is unchanged: same path, same inode, same size, and
    // this owner still holds an active claim on it. Move that row to the new device instead of
    // creating a duplicate; otherwise every restart leaves a full copy of the graph behind as
    // inactive claims (368k of 452k rows on one live install after six restarts). Anything weaker
    // than that exact match still records a new physical file, as before.
    const remounted = existing
      ? undefined
      : await this.db
          .selectFrom("ownership_claims as c")
          .innerJoin("physical_files as f", "f.id", "c.physical_file_id")
          .select("f.id")
          .where("c.owner_kind", "=", owner.ownerKind)
          .where("c.owner_ref", "=", owner.ownerRef)
          .where("c.active", "=", 1)
          .where("c.path", "=", filePath)
          .where("f.inode", "=", id.inode)
          .where("f.size_bytes", "=", id.sizeBytes)
          .where("f.device_id", "!=", id.deviceId)
          .executeTakeFirst();
    let physicalFileId: string;
    if (remounted) {
      physicalFileId = remounted.id;
      await this.db
        .updateTable("physical_files")
        .set({ device_id: id.deviceId, link_count: id.linkCount, last_seen_at: now })
        .where("id", "=", remounted.id)
        .execute();
    } else if (existing) {
      physicalFileId = existing.id;
      await this.db
        .updateTable("physical_files")
        .set({ size_bytes: id.sizeBytes, link_count: id.linkCount, last_seen_at: now })
        .where("id", "=", existing.id)
        .execute();
    } else {
      physicalFileId = randomUUID();
      await this.db
        .insertInto("physical_files")
        .values({
          id: physicalFileId,
          device_id: id.deviceId,
          inode: id.inode,
          size_bytes: id.sizeBytes,
          link_count: id.linkCount,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
    }
    const claim = await this.db
      .selectFrom("ownership_claims")
      .select(["id"])
      .where("physical_file_id", "=", physicalFileId)
      .where("owner_kind", "=", owner.ownerKind)
      .where("owner_ref", "=", owner.ownerRef)
      .executeTakeFirst();
    if (claim) {
      await this.db
        .updateTable("ownership_claims")
        .set({ path: filePath, active: 1, removed_at: null })
        .where("id", "=", claim.id)
        .execute();
    } else {
      await this.db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalFileId,
          owner_kind: owner.ownerKind,
          owner_ref: owner.ownerRef,
          path: filePath,
          active: 1,
          created_at: now,
          removed_at: null,
        })
        .execute();
    }
    return { physicalFileId, missing: false };
  }

  /** Reconcile one torrent (from qBittorrent-class client state) into the graph. */
  async ingestTorrent(t: TorrentInfo): Promise<{ torrentId: string; missing: boolean }> {
    const torrentId = `${t.clientId}:${t.hash}`;
    const now = nowIso();
    let anyMissing = false;
    const existing = await this.db
      .selectFrom("owned_torrents")
      .select(["id"])
      .where("id", "=", torrentId)
      .executeTakeFirst();
    const values = {
      client_id: t.clientId,
      hash: t.hash,
      name: t.name,
      save_path: t.savePath ?? null,
      category: t.category ?? null,
      tags: t.tags ? JSON.stringify(t.tags) : null,
      state: t.state ?? null,
      progress: t.progress ?? null,
      tracker: t.tracker ?? null,
      ratio: t.ratio ?? null,
      seed_time_seconds: t.seedTimeSeconds ?? null,
      seed_contract: t.seedContract ? JSON.stringify(t.seedContract) : null,
      mediarr_ref: t.mediarrRef ?? null,
      last_seen_at: now,
    };
    if (existing)
      await this.db.updateTable("owned_torrents").set(values).where("id", "=", torrentId).execute();
    else
      await this.db
        .insertInto("owned_torrents")
        .values({ id: torrentId, ...values, missing: 0 })
        .execute();

    for (const f of t.content) {
      const observed = await this.observeFile(f.absPath, {
        ownerKind: "torrent",
        ownerRef: torrentId,
      });
      if (observed.missing) anyMissing = true;
      const row = await this.db
        .selectFrom("torrent_content")
        .select(["id"])
        .where("torrent_id", "=", torrentId)
        .where("rel_path", "=", f.relPath)
        .executeTakeFirst();
      const cv = {
        abs_path: f.absPath,
        size_bytes: f.sizeBytes,
        physical_file_id: observed.missing ? null : observed.physicalFileId,
        missing: observed.missing ? 1 : 0,
      };
      if (row)
        await this.db.updateTable("torrent_content").set(cv).where("id", "=", row.id).execute();
      else
        await this.db
          .insertInto("torrent_content")
          .values({ id: randomUUID(), torrent_id: torrentId, rel_path: f.relPath, ...cv })
          .execute();
    }
    await this.db
      .updateTable("owned_torrents")
      .set({ missing: anyMissing ? 1 : 0 })
      .where("id", "=", torrentId)
      .execute();
    return { torrentId, missing: anyMissing };
  }

  /** Reconcile a library media file into the graph (owner = the file_asset). */
  async ingestLibraryFile(
    fileAssetId: string,
    filePath: string,
    expectedIdentity?: StatIdentity
  ): Promise<{ physicalFileId: string | null }> {
    const observed = await this.observeFile(
      filePath,
      { ownerKind: "library", ownerRef: fileAssetId },
      expectedIdentity
    );
    if (!observed.missing) {
      // A file_asset models one concrete library path. If earlier evidence for that same asset
      // points at a different inode, retain it as historical evidence but make it inactive before
      // any deletion plan reads the graph. Torrent owners legitimately span many files; this rule
      // is deliberately limited to the one-file library owner shape.
      await this.db
        .updateTable("ownership_claims")
        .set({ active: 0, removed_at: nowIso() })
        .where("owner_kind", "=", "library")
        .where("owner_ref", "=", fileAssetId)
        .where("physical_file_id", "!=", observed.physicalFileId)
        .where("active", "=", 1)
        .execute();
    }
    return { physicalFileId: observed.missing ? null : observed.physicalFileId };
  }

  /** Deactivate an owner's claims (a torrent removed from the client, a library file deleted). */
  async deactivateOwner(owner: OwnerRef, db: Db = this.db): Promise<void> {
    await db
      .updateTable("ownership_claims")
      .set({ active: 0, removed_at: nowIso() })
      .where("owner_kind", "=", owner.ownerKind)
      .where("owner_ref", "=", owner.ownerRef)
      .execute();
  }

  /**
   * Full-snapshot reconcile for ONE client (R12 — snapshot cleanup). Ingests every torrent currently
   * present at the client, then deactivates the claims of that client's torrents that are NO LONGER in
   * the snapshot (removed from the client). Without this, a torrent deleted in qBittorrent lingers as
   * a phantom owner forever, keeping its files fail-closed-unremovable in every deletion plan. Scoped
   * to `clientId` so a partial reconcile of a different client never deactivates these.
   */
  async reconcileClientSnapshot(
    clientId: string,
    torrents: TorrentInfo[]
  ): Promise<{ ingested: number; deactivated: number }> {
    const seen = new Set<string>();
    for (const t of torrents) {
      await this.ingestTorrent(t);
      seen.add(`${t.clientId}:${t.hash}`);
    }
    const known = await this.db
      .selectFrom("owned_torrents")
      .select(["id"])
      .where("client_id", "=", clientId)
      .execute();
    let deactivated = 0;
    for (const row of known) {
      if (seen.has(row.id)) continue;
      await this.deactivateOwner({ ownerKind: "torrent", ownerRef: row.id });
      await this.db
        .updateTable("owned_torrents")
        .set({ missing: 1 })
        .where("id", "=", row.id)
        .execute();
      deactivated++;
    }
    return { ingested: torrents.length, deactivated };
  }

  /** Read-only: given a path, find its physical file (by device+inode) and return classification + owners. */
  async ownersOfPath(filePath: string): Promise<{
    physicalFileId: string;
    classification: OwnershipClassification;
    owners: OwnerRef[];
  } | null> {
    const id = await this.stat(filePath).catch(() => null);
    if (!id) return null;
    const pf = await this.db
      .selectFrom("physical_files")
      .select(["id"])
      .where("device_id", "=", id.deviceId)
      .where("inode", "=", id.inode)
      .executeTakeFirst();
    if (!pf) return null;
    return {
      physicalFileId: pf.id,
      classification: await this.classify(pf.id),
      owners: await this.ownersOf(pf.id),
    };
  }

  async ownersOf(physicalFileId: string): Promise<OwnerRef[]> {
    const rows = await this.db
      .selectFrom("ownership_claims")
      .select(["owner_kind", "owner_ref"])
      .where("physical_file_id", "=", physicalFileId)
      .where("active", "=", 1)
      .execute();
    return rows.map((r) => ({ ownerKind: r.owner_kind, ownerRef: r.owner_ref }));
  }

  async classify(physicalFileId: string): Promise<OwnershipClassification> {
    const owners = await this.ownersOf(physicalFileId);
    const torrents = owners.filter((o) => o.ownerKind === "torrent");
    const library = owners.filter((o) => o.ownerKind === "library");
    if (torrents.length >= 2) return "cross-seeded";
    if (library.length >= 1 && torrents.length >= 1) return "owned-by-library";
    if (library.length >= 1) return "library-only";
    if (torrents.length >= 1) return "torrent-only";
    return "orphan-data";
  }

  /** Physical truth: two paths are the SAME file iff device+inode match (never name+size). */
  async hardlinkTruth(
    pathA: string,
    pathB: string
  ): Promise<{ same: boolean; a: StatIdentity | null; b: StatIdentity | null }> {
    const a = await this.stat(pathA).catch(() => null);
    const b = await this.stat(pathB).catch(() => null);
    const same = a != null && b != null && a.deviceId === b.deviceId && a.inode === b.inode;
    return { same, a, b };
  }

  /**
   * Detect intended-but-broken hardlinks: a library file and a torrent file with the same basename +
   * size that are DIFFERENT physical files (different inode) — a copy where a hardlink was intended.
   * Quantifies the wasted bytes (the duplicated copy).
   */
  async detectBrokenHardlinks(): Promise<
    { libraryPath: string; torrentPath: string; sizeBytes: number; wasteBytes: number }[]
  > {
    const claims = await this.db
      .selectFrom("ownership_claims")
      .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
      .select([
        "ownership_claims.owner_kind as kind",
        "ownership_claims.physical_file_id as pfid",
        "ownership_claims.path as path",
        "physical_files.size_bytes as size",
      ])
      .where("ownership_claims.active", "=", 1)
      .execute();
    const native = nativeHardlinks(claims);
    if (native) return native;
    const out: {
      libraryPath: string;
      torrentPath: string;
      sizeBytes: number;
      wasteBytes: number;
    }[] = [];
    // A seeded physical file is excluded entirely, even under a different name.
    // For every remaining library file the first same-name/size torrent is sufficient.
    const byNameAndSize = new Map<string, string>();
    const seededPhysical = new Set<string>();
    for (const t of claims) {
      if (t.kind !== "torrent") continue;
      seededPhysical.add(t.pfid);
      const key = `${path.basename(t.path)}|${String(t.size)}`;
      if (!byNameAndSize.has(key)) byNameAndSize.set(key, t.path);
    }
    if (!seededPhysical.size) return out;
    const seen = new Set<string>();
    const wastedPhysical = new Set<string>();
    for (const l of claims) {
      if (l.kind !== "library" || seededPhysical.has(l.pfid) || seen.has(l.path)) continue;
      const match = byNameAndSize.get(`${path.basename(l.path)}|${String(l.size)}`);
      if (match === undefined) continue;
      seen.add(l.path);
      const firstCopy = !wastedPhysical.has(l.pfid);
      wastedPhysical.add(l.pfid);
      out.push({
        libraryPath: l.path,
        torrentPath: match,
        sizeBytes: Number(l.size),
        wasteBytes: firstCopy ? Number(l.size) : 0,
      });
    }
    return out;
  }

  /** Internal evidence for an exact-byte repair review. This deliberately includes owner refs and
   * source paths and must never be returned directly from an API. Matching basename+size only makes
   * a candidate; callers must still prove roots, exclusive ownership and complete-file hashes. */
  async findBrokenHardlinkCandidates(limit = 50): Promise<{
    candidates: BrokenHardlinkCandidate[];
    truncated: boolean;
  }> {
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const maxClaims = 5_000;
    const rows = await this.db
      .selectFrom("ownership_claims")
      .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
      .select([
        "ownership_claims.owner_kind as kind",
        "ownership_claims.owner_ref as ownerRef",
        "ownership_claims.physical_file_id as physicalFileId",
        "ownership_claims.path as path",
        "physical_files.size_bytes as sizeBytes",
      ])
      .where("ownership_claims.active", "=", 1)
      .where("ownership_claims.owner_kind", "in", ["library", "torrent"])
      .orderBy("ownership_claims.physical_file_id")
      .orderBy("ownership_claims.owner_ref")
      .limit(maxClaims + 1)
      .execute();
    const claimsTruncated = rows.length > maxClaims;
    const buckets = new Map<string, typeof rows>();
    for (const row of rows.slice(0, maxClaims)) {
      const key = `${path.basename(row.path)}\0${String(row.sizeBytes)}`;
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    const candidates: BrokenHardlinkCandidate[] = [];
    outer: for (const key of [...buckets.keys()].sort()) {
      const bucket = buckets.get(key)!;
      const libraries = bucket.filter((row) => row.kind === "library");
      const torrents = bucket.filter((row) => row.kind === "torrent");
      for (const library of libraries) {
        for (const torrent of torrents) {
          if (library.physicalFileId === torrent.physicalFileId) continue;
          candidates.push({
            library: {
              path: library.path,
              physicalFileId: library.physicalFileId,
              owner: { ownerKind: "library", ownerRef: library.ownerRef },
            },
            torrent: {
              path: torrent.path,
              physicalFileId: torrent.physicalFileId,
              owner: { ownerKind: "torrent", ownerRef: torrent.ownerRef },
            },
            sizeBytes: Number(library.sizeBytes),
          });
          if (candidates.length > boundedLimit) break outer;
        }
      }
    }
    return {
      candidates: candidates.slice(0, boundedLimit),
      truncated: claimsTruncated || candidates.length > boundedLimit,
    };
  }

  /** Files under `roots` that no active owner claims → orphan data (no auto-cleanup; evidence only). */
  async detectOrphans(roots: string[]): Promise<{ path: string; sizeBytes: number }[]> {
    return (await this.scanOrphans(roots, { maxFiles: Number.MAX_SAFE_INTEGER })).orphans;
  }

  /**
   * S13 — bounded orphan scan. Walks `roots` in a deterministic (sorted, segment-lexicographic)
   * order, examines at most `maxFiles` files and reports at most `maxOrphans`; `nextCursor` resumes
   * a capped scan where it stopped. Runs as a background job, never inside an HTTP request.
   */
  async scanOrphans(
    roots: string[],
    options: {
      maxFiles?: number;
      maxOrphans?: number;
      cursor?: OrphanScanCursor | null;
      signal?: AbortSignal;
      onProgress?: (examined: number) => Promise<void> | void;
    } = {}
  ): Promise<OrphanScanResult> {
    const maxFiles = Math.max(1, options.maxFiles ?? 100_000);
    const maxOrphans = Math.max(1, options.maxOrphans ?? 1_000);
    const orphans: { path: string; sizeBytes: number }[] = [];
    const unavailablePaths: OrphanScanUnavailablePath[] = [];
    let unavailableCount = 0;
    const recordUnavailable = (filePath: string, operation: OrphanScanUnavailablePath["operation"], error: unknown) => {
      options.signal?.throwIfAborted();
      unavailableCount++;
      if (unavailablePaths.length >= 100) return;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const reason = code === "EACCES" || code === "EPERM" ? "permission-denied"
        : code === "ENOENT" || code === "ENOTDIR" ? "missing" : "read-failed";
      unavailablePaths.push({ path: filePath, operation, reason });
    };
    let examined = 0;
    let truncatedOrphans = false;
    const startRoot = Math.max(0, options.cursor?.rootIndex ?? 0);
    for (let rootIndex = startRoot; rootIndex < roots.length; rootIndex++) {
      const root = roots[rootIndex]!;
      const after = rootIndex === startRoot ? (options.cursor?.after ?? null) : null;
      let expectedResume = after ? path.join(root, ...after) : null;
      const walk = orderedWalk(root, after, (dir, error) => recordUnavailable(dir, "list-directory", error), options.signal);
      for await (const filePath of walk) {
        options.signal?.throwIfAborted();
        if (expectedResume && filePath !== expectedResume) {
          recordUnavailable(expectedResume, "stat-file", { code: "ENOENT" });
        }
        expectedResume = null;
        if (examined >= maxFiles) {
          return {
            orphans,
            examined,
            complete: false,
            truncatedOrphans,
            unavailableCount,
            unavailablePaths,
            nextCursor: { rootIndex, after: path.relative(root, filePath).split(path.sep) },
          };
        }
        examined++;
        if (examined % 1000 === 0) await options.onProgress?.(examined);
        let id: StatIdentity;
        try {
          id = await this.stat(filePath);
        } catch (error) {
          recordUnavailable(filePath, "stat-file", error);
          continue;
        }
        const pf = await this.db
          .selectFrom("physical_files")
          .select(["id"])
          .where("device_id", "=", id.deviceId)
          .where("inode", "=", id.inode)
          .executeTakeFirst();
        const claimed = pf
          ? await this.db
              .selectFrom("ownership_claims")
              .select(["id"])
              .where("physical_file_id", "=", pf.id)
              .where("active", "=", 1)
              .executeTakeFirst()
          : undefined;
        if (
          !claimed &&
          !(await hasProtectedFileClaim(this.db, { path: filePath, identity: id }))
        ) {
          if (orphans.length < maxOrphans) orphans.push({ path: filePath, sizeBytes: id.sizeBytes });
          else truncatedOrphans = true;
        }
      }
      if (expectedResume) recordUnavailable(expectedResume, "stat-file", { code: "ENOENT" });
    }
    options.signal?.throwIfAborted();
    return { orphans, examined, complete: unavailableCount === 0, truncatedOrphans, unavailableCount, unavailablePaths, nextCursor: null };
  }

  /**
   * Ownership-aware deletion PLANNER. Proves, for every physical file the requested owner references,
   * whether another owner still needs it. FAILS CLOSED on ambiguity: a claimed path that no longer
   * resolves to its recorded inode (moved / hardlink-replaced-by-copy / deleted externally) blocks the
   * plan rather than guessing. Never deletes — execution is downstream (Journal / Recycle / Tombstone).
   */
  async planDeletion(
    owner: OwnerRef,
    options: { representationRelease?: MusicRepresentationRelease | undefined } = {}
  ): Promise<DeletionPlan> {
    const representationRelease = options.representationRelease;
    const claims = await this.db
      .selectFrom("ownership_claims")
      .selectAll()
      .where("owner_kind", "=", owner.ownerKind)
      .where("owner_ref", "=", owner.ownerRef)
      .where("active", "=", 1)
      .execute();
    if (
      claims.length === 0 &&
      owner.ownerKind === "library" &&
      (await hasProtectedFileClaim(this.db, { fileAssetId: owner.ownerRef, representationRelease }))
    )
      return {
        requested: owner,
        items: [],
        action: "blocked-ambiguous",
        safe: false,
        freedBytes: 0,
        notes: ["active staged derivation protects the original file"],
      };
    if (claims.length === 0)
      return {
        requested: owner,
        items: [],
        action: "nothing-owned",
        safe: true,
        freedBytes: 0,
        notes: ["requested owner has no active claims"],
      };

    const items: DeletionPlanItem[] = [];
    const notes: string[] = [];
    let ambiguous = false;
    let anyRemovable = false;
    let allRegistrationOnly = true;

    for (const claim of claims) {
      const pf = await this.db
        .selectFrom("physical_files")
        .selectAll()
        .where("id", "=", claim.physical_file_id)
        .executeTakeFirst();
      if (!pf) {
        ambiguous = true;
        items.push({
          physicalFileId: claim.physical_file_id,
          path: claim.path,
          sizeBytes: 0,
          otherOwners: [],
          removable: false,
          reason: "physical file record missing — ambiguous",
        });
        continue;
      }
      // re-verify the recorded path still resolves to the SAME inode (fail closed on drift)
      const live = await this.stat(claim.path).catch(() => null);
      if (!live || live.deviceId !== pf.device_id || live.inode !== pf.inode) {
        ambiguous = true;
        items.push({
          physicalFileId: pf.id,
          path: claim.path,
          sizeBytes: Number(pf.size_bytes),
          otherOwners: [],
          removable: false,
          reason: !live
            ? "path no longer exists — ambiguous, fail closed"
            : live.sizeBytes === Number(pf.size_bytes)
              ? // S8 — e.g. the Unraid mover (cache → array) changes (dev, ino) without touching the
                // bytes. Still never removable: re-observe/re-verify to refresh the ownership evidence.
                "identity drift: path resolves to a different (dev, ino) with unchanged size (e.g. Unraid mover) — re-verify and re-observe before deletion, fail closed"
              : "path now resolves to a different inode (copy/replaced) — ambiguous, fail closed",
        });
        continue;
      }
      if (
        await hasProtectedFileClaim(this.db, {
          ...(owner.ownerKind === "library" ? { fileAssetId: owner.ownerRef } : {}),
          path: claim.path,
          identity: live,
          representationRelease,
        })
      ) {
        ambiguous = true;
        items.push({
          physicalFileId: pf.id,
          path: claim.path,
          sizeBytes: Number(pf.size_bytes),
          otherOwners: [],
          removable: false,
          reason: "active staged derivation protects this source or owned artifact",
        });
        continue;
      }
      const others = (await this.ownersOf(pf.id)).filter(
        (o) => !(o.ownerKind === owner.ownerKind && o.ownerRef === owner.ownerRef)
      );
      if (others.length > 0) {
        items.push({
          physicalFileId: pf.id,
          path: claim.path,
          sizeBytes: Number(pf.size_bytes),
          otherOwners: others,
          removable: false,
          reason: `still required by ${others.map((o) => `${o.ownerKind}:${o.ownerRef}`).join(", ")} — preserve data`,
        });
      } else {
        anyRemovable = true;
        allRegistrationOnly = false;
        items.push({
          physicalFileId: pf.id,
          path: claim.path,
          sizeBytes: Number(pf.size_bytes),
          otherOwners: [],
          removable: true,
          reason: "no remaining owner — data removable after Seed Contract + retention checks",
        });
      }
    }

    if (ambiguous) {
      notes.push(
        "ownership uncertain for one or more files; refusing to plan destructive removal (fail closed)"
      );
      return {
        requested: owner,
        items,
        action: "blocked-ambiguous",
        safe: false,
        freedBytes: 0,
        notes,
      };
    }
    if (allRegistrationOnly) {
      notes.push(
        "all bytes are still owned by other owners; remove only the registration for the requested owner"
      );
      return {
        requested: owner,
        items,
        action: "remove-registration-only",
        safe: true,
        freedBytes: 0,
        notes,
      };
    }
    const freed = items.filter((i) => i.removable).reduce((a, b) => a + b.sizeBytes, 0);
    notes.push(
      "some bytes have no remaining owner; removal is planned but gated by Seed Contract + retention downstream"
    );
    return {
      requested: owner,
      items,
      action: "data-removable-after-contracts",
      safe: true,
      freedBytes: anyRemovable ? freed : 0,
      notes,
    };
  }
}

export interface OrphanScanCursor {
  /** index into the scanned roots */
  rootIndex: number;
  /** path segments (relative to that root) of the first file NOT yet examined */
  after: string[];
}

export interface OrphanScanUnavailablePath {
  path: string;
  operation: "list-directory" | "stat-file";
  reason: "permission-denied" | "missing" | "read-failed";
}

export interface OrphanScanResult {
  orphans: { path: string; sizeBytes: number }[];
  examined: number;
  /** Reached the end of the walk without unreadable data. The live filesystem is not a snapshot. */
  complete: boolean;
  /** more orphans exist than were reported */
  truncatedOrphans: boolean;
  unavailableCount: number;
  /** Bounded sample of directories and files that could not be verified. */
  unavailablePaths: OrphanScanUnavailablePath[];
  nextCursor: OrphanScanCursor | null;
}

function compareSegments(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return a.length - b.length;
}

/**
 * Files under `root` in segment-lexicographic order (names sorted per directory), skipping every
 * file before `resumeAt` and every directory subtree that lies entirely before it.
 */
async function* orderedWalk(
  root: string,
  resumeAt: readonly string[] | null,
  onUnavailable: (dir: string, error: unknown) => void,
  signal?: AbortSignal
): AsyncGenerator<string> {
  async function* visit(dir: string, segments: string[]): AsyncGenerator<string> {
    signal?.throwIfAborted();
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      onUnavailable(dir, error);
      return [];
    });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const e of entries) {
      // the per-root recycle bin and dedup stages are Mediarr-owned, never orphans or waste
      if (isMediarrInternalEntryName(e.name)) continue;
      const childSegments = [...segments, e.name];
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (resumeAt) {
          const isPrefix =
            childSegments.length <= resumeAt.length &&
            childSegments.every((segment, i) => segment === resumeAt[i]);
          if (!isPrefix && compareSegments(childSegments, resumeAt) < 0) continue;
        }
        yield* visit(full, childSegments);
      } else if (e.isFile()) {
        if (resumeAt && compareSegments(childSegments, resumeAt) < 0) continue;
        yield full;
      }
    }
  }
  yield* visit(root, []);
}
