import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { isPostgresDb, sql, type Db, type RecycleItemsTable } from "@mediarr/database";
import {
  captureTargetContainment,
  hasOtherAudiobookPartReferences,
  isWithin,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  type ReviewedRecycle,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import {
  MAX_AUDIOBOOK_DISC_INDEX,
  MAX_AUDIOBOOK_PART_COUNT,
  MAX_AUDIOBOOK_PART_INDEX,
} from "./resolver.js";

export class TransformSourceConflict extends Error {
  constructor(
    message = "Audiobook source binding, object, bytes or ownership changed; review the retained representations."
  ) {
    super(message);
    this.name = "TransformSourceConflict";
  }
}

const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const bounded = (db: Db, column: string, limit: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${limit} then ${sql.ref(column)} else null end`;
const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= limit &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const finite = (value: number | null) => value === null || (Number.isFinite(value) && value >= 0);

async function asset(db: Db, id: string) {
  return db
    .selectFrom("file_assets")
    .select([
      bounded(db, "id", 256).as("id"),
      bounded(db, "path", 8192).as("path"),
      bounded(db, "device_id", 64).as("device"),
      bounded(db, "inode", 64).as("inode"),
      bounded(db, "mtime", 64).as("mtime"),
      "size_bytes as size",
      "link_count as links",
      sql<number>`case when missing_since is null and post_processing_until is null then 1 else 0 end`.as(
        "available"
      ),
    ])
    .where("id", "=", id)
    .executeTakeFirst();
}

async function ownershipClaims(db: Db, fileAssetId: string) {
  return db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select([
      bounded(db, "c.id", 256).as("id"),
      bounded(db, "c.path", 8192).as("path"),
      bounded(db, "p.id", 256).as("physicalId"),
      bounded(db, "p.device_id", 64).as("device"),
      bounded(db, "p.inode", 64).as("inode"),
      "p.size_bytes as size",
    ])
    .where("c.owner_kind", "=", "library")
    .where("c.owner_ref", "=", fileAssetId)
    .where("c.active", "=", 1)
    .limit(2)
    .execute();
}

async function binding(
  db: Db,
  editionId: string,
  representationId: string,
  exclusive: boolean,
  partId?: string
) {
  const representation = await db
    .selectFrom("audiobook_representations")
    .select([
      bounded(db, "id", 256).as("id"),
      bounded(db, "edition_identity_id", 256).as("editionId"),
      bounded(db, "kind", 32).as("kind"),
      bounded(db, "container", 1000).as("container"),
      bounded(db, "quality", 1000).as("quality"),
      bounded(db, "source", 32).as("source"),
      bounded(db, "status", 32).as("status"),
      "total_duration_seconds as duration",
      "part_count as count",
      sql<number>`case when ${bytes(db, "container")} <= 1000 and ${bytes(db, "quality")} <= 1000 then 1 else 0 end`.as(
        "bounded"
      ),
    ])
    .where("id", "=", representationId)
    .executeTakeFirst();
  if (
    !representation ||
    representation.id !== representationId ||
    representation.editionId !== editionId ||
    !["single-file", "multi-file"].includes(representation.kind ?? "") ||
    !["acquired", "generated"].includes(representation.source ?? "") ||
    !finite(representation.duration) ||
    representation.bounded !== 1
  )
    throw new TransformSourceConflict(
      "Source representation is unavailable or incomplete; review before M4B conversion."
    );
  if (representation.status !== "filled")
    throw new TransformSourceConflict("all source parts must be present before M4B conversion");
  let query = db
    .selectFrom("audiobook_parts")
    .select([
      bounded(db, "id", 256).as("id"),
      bounded(db, "file_asset_id", 256).as("fileAssetId"),
      bounded(db, "status", 32).as("status"),
      bounded(db, "title", 1000).as("title"),
      "disc_number as disc",
      "part_number as part",
      "duration_seconds as duration",
      sql<number>`case when ${bytes(db, "title")} <= 1000 then 1 else 0 end`.as("bounded"),
    ])
    .where("representation_id", "=", representationId)
    .orderBy("disc_number")
    .orderBy("part_number")
    .orderBy("id")
    .limit(partId === undefined ? MAX_AUDIOBOOK_PART_COUNT + 1 : 1);
  if (partId !== undefined) query = query.where("id", "=", partId);
  const rows = await query.execute();
  if (
    !rows.length ||
    rows.length > MAX_AUDIOBOOK_PART_COUNT ||
    (partId === undefined ? representation.count !== rows.length : rows.length !== 1)
  )
    throw new TransformSourceConflict(
      "Source part count is unavailable or exceeds the supported limit."
    );
  const parts = [];
  const ids = new Set<string>(),
    paths = new Set<string>(),
    positions = new Set<string>();
  for (const row of rows) {
    if (row.status !== "present" || !text(row.fileAssetId, 256))
      throw new TransformSourceConflict("all source parts must be present before M4B conversion");
    if (
      !text(row.id, 256) ||
      row.bounded !== 1 ||
      !finite(row.duration) ||
      !Number.isSafeInteger(row.part) ||
      row.part < 1 ||
      row.part > MAX_AUDIOBOOK_PART_INDEX ||
      (row.disc !== null &&
        (!Number.isSafeInteger(row.disc) || row.disc < 1 || row.disc > MAX_AUDIOBOOK_DISC_INDEX))
    )
      throw new TransformSourceConflict();
    const file = await asset(db, row.fileAssetId);
    if (
      !file ||
      file.id !== row.fileAssetId ||
      !text(file.path, 8192) ||
      !path.isAbsolute(file.path) ||
      !text(file.device, 64) ||
      !text(file.inode, 64) ||
      !text(file.mtime, 64) ||
      !Number.isFinite(Date.parse(file.mtime)) ||
      file.available !== 1 ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.links === null ||
      !Number.isSafeInteger(file.links) ||
      file.links < 1
    )
      throw new TransformSourceConflict();
    const normalized =
      process.platform === "win32"
        ? path.resolve(file.path).toLowerCase()
        : path.resolve(file.path);
    const position = `${row.disc ?? 1}:${row.part}`;
    if (ids.has(row.fileAssetId) || paths.has(normalized) || positions.has(position))
      throw new TransformSourceConflict();
    ids.add(row.fileAssetId);
    paths.add(normalized);
    positions.add(position);
    parts.push({
      ...row,
      id: row.id,
      fileAssetId: row.fileAssetId,
      ownership: exclusive ? await ownershipClaims(db, row.fileAssetId) : null,
      asset: {
        ...file,
        path: file.path,
        device: file.device,
        inode: file.inode,
        mtime: file.mtime,
      },
    });
  }
  return { representation, parts };
}

type Binding = Awaited<ReturnType<typeof binding>>;
type Snapshot = Awaited<ReturnType<typeof sourceContentSnapshot>>;
export type TransformSource = Readonly<{
  part: Binding["parts"][number];
  snapshot: Snapshot;
  containment: TargetContainmentEvidence;
  reviewed: ReviewedRecycle;
}>;
type Source = TransformSource;
function immutable<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

export class TransformSourceAuthority {
  private readonly recycled = new Map<string, { path: string; snapshot: Snapshot }>();
  private constructor(
    readonly original: Binding,
    readonly sources: readonly Source[],
    private readonly exclusive: boolean,
    private readonly editionId: string,
    private readonly representationId: string,
    private readonly signal?: AbortSignal
  ) {}

  static async capture(
    db: Db,
    editionId: string,
    representationId: string,
    libraryRoot: string,
    exclusive: boolean,
    assertCurrent: (db?: Db) => Promise<void>,
    signal?: AbortSignal
  ) {
    if (db.isTransaction || !text(editionId, 256) || !text(representationId, 256))
      throw new TransformSourceConflict();
    const transaction = db.transaction();
    const original = await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => {
      await assertCurrent(trx);
      const first = await binding(trx, editionId, representationId, exclusive);
      await assertCurrent(trx);
      if (
        JSON.stringify(await binding(trx, editionId, representationId, exclusive)) !==
        JSON.stringify(first)
      )
        throw new TransformSourceConflict();
      return first;
    });
    const sources: Source[] = [];
    for (const part of original.parts) {
      if (!isWithin(path.resolve(libraryRoot), path.resolve(part.asset.path)))
        throw new TransformSourceConflict();
      const containment = await captureTargetContainment(libraryRoot, part.asset.path);
      if (containment.rootPath !== path.resolve(libraryRoot)) throw new TransformSourceConflict();
      // Full-byte reads never execute inside a SQL writer transaction.
      const snapshot = await sourceContentSnapshot(
        part.asset.path,
        {
          deviceId: part.asset.device,
          inode: part.asset.inode,
          type: "file",
          sizeBytes: part.asset.size,
          linkCount: part.asset.links!,
        },
        signal
      );
      const stat = await statIdentity(part.asset.path);
      if (stat.mtime !== part.asset.mtime) throw new TransformSourceConflict();
      sources.push(
        immutable({
          part,
          snapshot,
          containment,
          reviewed: {
            intentId: randomUUID(),
            expectedSource: snapshot.identity,
            sha256: snapshot.sha256,
            expectedMtime: stat.mtime,
          },
        })
      );
    }
    const proof = new TransformSourceAuthority(
      immutable(original),
      Object.freeze(sources),
      exclusive,
      editionId,
      representationId,
      signal
    );
    await assertCurrent();
    await proof.assertCurrent(db);
    return proof;
  }

  async assertCurrent(db: Db, sourceRemoved = false): Promise<void> {
    this.signal?.throwIfAborted();
    if (!sourceRemoved) {
      if (
        JSON.stringify(await binding(db, this.editionId, this.representationId, this.exclusive)) !==
        JSON.stringify(this.original)
      )
        throw new TransformSourceConflict();
    } else {
      if (
        this.recycled.size !== this.sources.length ||
        (await db
          .selectFrom("audiobook_representations")
          .select("id")
          .where("id", "=", this.representationId)
          .executeTakeFirst()) ||
        (await db
          .selectFrom("audiobook_parts")
          .select("id")
          .where("representation_id", "=", this.representationId)
          .limit(1)
          .executeTakeFirst())
      )
        throw new TransformSourceConflict();
      for (const source of this.sources) {
        if (
          JSON.stringify(await asset(db, source.part.fileAssetId)) !==
          JSON.stringify(source.part.asset)
        )
          throw new TransformSourceConflict();
      }
    }
    for (const source of this.sources) {
      await this.assertObject(source);
      if (this.exclusive) await this.assertOwnership(db, source);
    }
  }

  async assertSource(db: Db, source: Source): Promise<void> {
    this.signal?.throwIfAborted();
    const current = await binding(
      db,
      this.editionId,
      this.representationId,
      this.exclusive,
      source.part.id
    );
    if (
      JSON.stringify(current.representation) !== JSON.stringify(this.original.representation) ||
      JSON.stringify(current.parts[0]) !== JSON.stringify(source.part)
    )
      throw new TransformSourceConflict();
    await this.assertObject(source);
    if (this.exclusive) await this.assertOwnership(db, source);
  }

  private async assertObject(source: Source) {
    const moved = this.recycled.get(source.part.id);
    if (
      moved &&
      (await lstat(source.part.asset.path).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      ))
    )
      throw new TransformSourceConflict();
    const current = await lstat(moved?.path ?? source.part.asset.path, { bigint: true });
    const expected = moved?.snapshot ?? source.snapshot;
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      String(current.dev) !== expected.identity.deviceId ||
      String(current.ino) !== expected.identity.inode ||
      Number(current.size) !== expected.identity.sizeBytes ||
      Number(current.nlink) !== expected.identity.linkCount ||
      String(current.mtimeNs) !== expected.mtimeNs ||
      String(current.ctimeNs) !== expected.ctimeNs ||
      !(await verifyTargetContainment(source.containment))
    )
      throw new TransformSourceConflict();
  }

  private async assertOwnership(db: Db, source: Source) {
    const claims = await ownershipClaims(db, source.part.fileAssetId);
    const claim = claims[0];
    if (
      JSON.stringify(claims) !== JSON.stringify(source.part.ownership) ||
      claims.length !== 1 ||
      !claim ||
      !text(claim.id, 256) ||
      !text(claim.physicalId, 256) ||
      claim.path !== source.part.asset.path ||
      claim.device !== source.snapshot.identity.deviceId ||
      claim.inode !== source.snapshot.identity.inode ||
      Number(claim.size) !== source.snapshot.identity.sizeBytes ||
      source.snapshot.identity.linkCount !== 1
    )
      throw new TransformSourceConflict();
    if (
      await db
        .selectFrom("ownership_claims")
        .select(sql<number>`1`.as("present"))
        .where("physical_file_id", "=", claim.physicalId)
        .where("active", "=", 1)
        .where("id", "!=", claim.id)
        .limit(1)
        .executeTakeFirst()
    )
      throw new TransformSourceConflict();
    if (await hasOtherAudiobookPartReferences(db, source.part.fileAssetId, source.part.id))
      throw new TransformSourceConflict();
    if (!this.recycled.has(source.part.id)) {
      const plan = await new OwnershipGraph(db).planDeletion({
        ownerKind: "library",
        ownerRef: source.part.fileAssetId,
      });
      if (
        !plan.safe ||
        plan.action !== "data-removable-after-contracts" ||
        plan.items.length !== 1 ||
        !plan.items[0]!.removable ||
        plan.items[0]!.path !== source.part.asset.path ||
        plan.items[0]!.otherOwners.length
      )
        throw new TransformSourceConflict();
    }
  }

  async assertBytes(onlySource?: Source): Promise<void> {
    for (const source of onlySource === undefined ? this.sources : [onlySource]) {
      const moved = this.recycled.get(source.part.id);
      const current = await sourceContentSnapshot(
        moved?.path ?? source.part.asset.path,
        source.snapshot.identity,
        this.signal
      );
      const expected = moved?.snapshot ?? source.snapshot;
      if (
        current.sha256 !== source.snapshot.sha256 ||
        current.mtimeNs !== expected.mtimeNs ||
        current.ctimeNs !== expected.ctimeNs
      )
        throw new TransformSourceConflict();
    }
  }

  async recordRecycled(source: Source, receipt: RecycleItemsTable) {
    if (
      receipt.id !== source.reviewed.intentId ||
      receipt.original_path !== source.part.asset.path ||
      !path.isAbsolute(receipt.recycle_path)
    )
      throw new TransformSourceConflict();
    const snapshot = await sourceContentSnapshot(
      receipt.recycle_path,
      source.snapshot.identity,
      this.signal
    );
    if (snapshot.sha256 !== source.snapshot.sha256 || snapshot.mtimeNs !== source.snapshot.mtimeNs)
      throw new TransformSourceConflict();
    this.recycled.set(source.part.id, {
      path: receipt.recycle_path,
      snapshot: immutable(snapshot),
    });
    await this.assertObject(source);
  }
}
