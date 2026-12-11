import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  isPostgresDb,
  nowIso,
  sql,
  type Db,
  type ReaderItemBindingsTable,
} from "@mediarr/database";
import {
  validReaderId,
  type ReaderAccount,
  type ReaderItem,
  type ReaderKind,
} from "@mediarr/integrations";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import { toServerPath } from "./mediaServerDrift.js";

export type ReaderProgressRead = (
  integrationId: string,
  remoteItemId: string,
  signal?: AbortSignal
) => Promise<{ account: ReaderAccount; item: ReaderItem } | null>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const settingsSchema = z.object({
  userId: z.string().min(1).max(128),
  pathMappings: z
    .array(
      z
        .object({
          mediarrPath: z.string().min(1).max(8192),
          serverPath: z.string().min(1).max(8192),
        })
        .strict()
    )
    .max(32)
    .default([]),
});
class SourceUnknown extends Error {
  constructor(readonly reasonCode: string) {
    super("Current reading source is unavailable");
  }
}
function unknown(reason: string): never {
  throw new SourceUnknown(reason);
}
function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Reading binding or source changed. Refresh and review again.",
    409
  );
}
const bounded = (db: Db, column: string, limit: number) => {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${limit} then ${ref} else null end`;
};
async function configuration(db: Db, integrationId: string) {
  const row = await db
    .selectFrom("integrations")
    .select(["id", "kind", "name", "enabled", bounded(db, "settings", 262144).as("settings")])
    .where("id", "=", integrationId)
    .executeTakeFirst();
  if (!row || !["komga", "kavita"].includes(row.kind) || row.enabled !== 1 || !row.settings)
    unknown("reader-connection-unavailable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.settings);
  } catch {
    unknown("reader-config-unavailable");
  }
  const settings = settingsSchema.safeParse(parsed);
  if (
    !settings.success ||
    (row.kind !== "komga" && row.kind !== "kavita") ||
    !validReaderId(row.kind, settings.data.userId)
  )
    unknown("reader-config-unavailable");
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    userId: settings.data.userId,
    mappings: settings.data.pathMappings,
    revision: digest([row.id, row.kind, row.enabled, row.settings]),
  };
}
async function source(db: Db, fileId: string, roots: RegisteredRoot[]) {
  const [books, comics, file] = await Promise.all([
    db
      .selectFrom("edition_format_assets as a")
      .innerJoin("book_editions as e", "e.id", "a.edition_id")
      .select(["e.id", "e.work_identity_id", "e.kind", "a.format", "a.part_number"])
      .where("a.file_asset_id", "=", fileId)
      .limit(2)
      .execute(),
    db
      .selectFrom("comic_issues")
      .select(["identity_id", "series_identity_id"])
      .where("file_asset_id", "=", fileId)
      .limit(2)
      .execute(),
    db
      .selectFrom("file_assets")
      .select([
        "id",
        bounded(db, "path", 8192).as("path"),
        "device_id",
        "inode",
        "mtime",
        "size_bytes",
        "missing_since",
        "post_processing_until",
      ])
      .where("id", "=", fileId)
      .executeTakeFirst(),
  ]);
  if (
    books.length + comics.length !== 1 ||
    books.some((book) => book.kind !== "ebook") ||
    !file?.path ||
    !file.device_id ||
    !file.inode ||
    !file.mtime ||
    file.missing_since !== null ||
    (file.post_processing_until &&
      (!Number.isFinite(Date.parse(file.post_processing_until)) ||
        file.post_processing_until > nowIso()))
  )
    unknown("current-file-binding-unavailable");
  const owner = books[0]
    ? { domain: "book" as const, identityId: books[0].id, parentId: books[0].work_identity_id }
    : {
        domain: "comic" as const,
        identityId: comics[0]!.identity_id,
        parentId: comics[0]!.series_identity_id,
      };
  await containPath(
    file.path,
    roots.filter((root) => root.kind === "library" && root.domain === owner.domain)
  ).catch(() => unknown("registered-source-unavailable"));
  const stat = await lstat(file.path, { bigint: true }).catch(() =>
    unknown("current-source-unavailable")
  );
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    String(stat.dev) !== file.device_id ||
    String(stat.ino) !== file.inode ||
    Number(stat.size) !== Number(file.size_bytes) ||
    new Date(Number(stat.mtimeMs)).toISOString() !== file.mtime
  )
    unknown("source-identity-changed");
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select(["c.path", "c.owner_ref", "c.owner_kind", "p.device_id", "p.inode", "p.size_bytes"])
    .where("c.active", "=", 1)
    .where("c.owner_kind", "=", "library")
    .where("c.owner_ref", "=", fileId)
    .limit(2)
    .execute();
  if (
    claims.length !== 1 ||
    claims[0]!.path !== file.path ||
    claims[0]!.device_id !== file.device_id ||
    claims[0]!.inode !== file.inode ||
    Number(claims[0]!.size_bytes) !== Number(file.size_bytes)
  )
    unknown("source-ownership-unverified");
  const aliases = await db
    .selectFrom("file_assets")
    .select(["id", bounded(db, "path", 8192).as("path")])
    .where("device_id", "=", file.device_id)
    .where("inode", "=", file.inode)
    .orderBy("id")
    .limit(101)
    .execute();
  if (!aliases.length || aliases.length > 100 || aliases.some((alias) => !alias.path))
    unknown("source-aliases-unavailable");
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
    unknown("source-visibility-unavailable");
  for (const root of roots.filter((root) => root.domain === "adult")) {
    const privatePath = await realPathAllowingMissing(root.path);
    for (const alias of aliases)
      if (isWithin(privatePath, await realPathAllowingMissing(alias.path!)))
        unknown("source-visibility-unavailable");
  }
  const final = await lstat(file.path, { bigint: true }).catch(() =>
    unknown("current-source-unavailable")
  );
  const physical = {
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    linkCount: String(stat.nlink),
  };
  if (
    String(final.dev) !== physical.deviceId ||
    String(final.ino) !== physical.inode ||
    String(final.size) !== String(physical.sizeBytes) ||
    String(final.mtimeNs) !== physical.mtimeNs ||
    String(final.ctimeNs) !== physical.ctimeNs ||
    final.isSymbolicLink()
  )
    unknown("source-identity-changed");
  return {
    file,
    owner,
    revision: digest({ file, owner, books, comics, claims, aliases, physical, roots }),
  };
}
function exactRemote(
  kind: ReaderKind,
  config: Awaited<ReturnType<typeof configuration>>,
  local: Awaited<ReturnType<typeof source>>,
  remote: { account: ReaderAccount; item: ReaderItem } | null,
  remoteId: string
): boolean {
  if (
    !remote ||
    remote.account.id !== config.userId ||
    remote.item.id !== remoteId ||
    remote.item.files.length !== 1
  )
    return false;
  let expected: string;
  try {
    expected = toServerPath(local.file.path!, config.mappings);
  } catch {
    return false;
  }
  const file = remote.item.files[0]!;
  try {
    const received = toServerPath(file.path, []);
    if (received !== expected || file.sizeBytes !== Number(local.file.size_bytes)) return false;
    if (config.mappings.length) {
      const candidates = config.mappings
        .map((mapping) => ({
          from: toServerPath(mapping.serverPath, []),
          to: toServerPath(mapping.mediarrPath, []),
        }))
        .filter((mapping) =>
          mapping.from === "/"
            ? received.startsWith("/")
            : received === mapping.from || received.startsWith(mapping.from + "/")
        )
        .sort((a, b) => b.from.length - a.from.length);
      const first = candidates[0];
      if (!first) return false;
      const values = candidates
        .filter((candidate) => candidate.from.length === first.from.length)
        .map((candidate) => {
          const suffix = received.slice(candidate.from.length).replace(/^\/+/, "");
          return suffix ? `${candidate.to === "/" ? "" : candidate.to}/${suffix}` : candidate.to;
        });
      if (new Set(values).size !== 1 || values[0] !== toServerPath(local.file.path!, []))
        return false;
    }
  } catch {
    return false;
  }
  // Komga's documented DTO serializes this timestamp at whole-second precision.
  if (
    kind === "komga" &&
    (!file.modifiedAt ||
      Math.floor(Date.parse(local.file.mtime!) / 1000) !==
        Math.floor(Date.parse(file.modifiedAt) / 1000))
  )
    return false;
  return true;
}
async function binding(db: Db, integrationId: string, fileId: string) {
  return (
    (await db
      .selectFrom("reader_item_bindings")
      .selectAll()
      .where("integration_id", "=", integrationId)
      .where("file_asset_id", "=", fileId)
      .executeTakeFirst()) ?? null
  );
}
function progress(item: ReaderItem | null) {
  return {
    state: item?.state ?? "unknown",
    pagesRead: item?.pagesRead ?? null,
    pagesTotal: item?.pagesTotal ?? null,
    observedAt: nowIso(),
    providerUpdatedAt: item?.observedModifiedAt ?? null,
  };
}
type Preview = {
  db: Db;
  integrationId: string;
  fileId: string;
  remoteId: string;
  actor: string;
  expires: number;
  configRevision: string;
  sourceRevision: string;
  existing: ReaderItemBindingsTable | null;
};
const previews = new Map<string, Preview>();
export async function previewReaderBinding(
  db: Db,
  integrationId: string,
  fileId: string,
  remoteId: string,
  actor: string,
  roots: () => RegisteredRoot[],
  read: ReaderProgressRead,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const config = await configuration(db, integrationId),
    local = await source(db, fileId, roots()),
    existing = await binding(db, integrationId, fileId);
  if (!validReaderId(config.kind, remoteId))
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid reader item identifier", 400);
  let remote: Awaited<ReturnType<ReaderProgressRead>>;
  try {
    remote = await read(integrationId, remoteId, signal);
  } catch {
    signal?.throwIfAborted();
    throw new AppError(ErrorCode.CONFLICT, "Reader server is currently unavailable", 409);
  }
  signal?.throwIfAborted();
  if (
    (await configuration(db, integrationId)).revision !== config.revision ||
    (await source(db, fileId, roots())).revision !== local.revision ||
    digest(await binding(db, integrationId, fileId)) !== digest(existing)
  )
    changed();
  const occupied = await db
    .selectFrom("reader_item_bindings")
    .select("file_asset_id")
    .where("integration_id", "=", integrationId)
    .where("remote_item_id", "=", remoteId)
    .where("file_asset_id", "!=", fileId)
    .limit(1)
    .executeTakeFirst();
  const reasonCode = occupied
    ? "remote-item-already-bound"
    : !exactRemote(config.kind, config, local, remote, remoteId)
      ? "exact-reader-source-unverified"
      : null;
  let previewToken: string | null = null,
    expiresAt: string | null = null;
  if (!reasonCode) {
    for (const [key, p] of previews) if (p.expires <= Date.now()) previews.delete(key);
    while (previews.size >= 32) previews.delete(previews.keys().next().value!);
    previewToken = randomUUID();
    const expires = Date.now() + 600000;
    expiresAt = new Date(expires).toISOString();
    previews.set(previewToken, {
      db,
      integrationId,
      fileId,
      remoteId,
      actor,
      expires,
      configRevision: config.revision,
      sourceRevision: local.revision,
      existing,
    });
  }
  return {
    integrationId,
    fileAssetId: fileId,
    status: reasonCode ? ("unknown" as const) : ("ready" as const),
    reasonCode,
    previewToken,
    expiresAt,
    existingRevision: existing ? digest(existing) : null,
    connection: { kind: config.kind, name: config.name },
    source: local.owner,
    progress: progress(reasonCode ? null : remote!.item),
  };
}
export async function saveReaderBinding(
  db: Db,
  integrationId: string,
  token: string,
  actor: string,
  roots: () => RegisteredRoot[],
  read: ReaderProgressRead,
  authorize: (db: Db) => Promise<void>,
  signal?: AbortSignal
) {
  const preview = previews.get(token);
  if (
    !preview ||
    preview.db !== db ||
    preview.integrationId !== integrationId ||
    preview.actor !== actor ||
    preview.expires <= Date.now()
  )
    changed();
  const config = await configuration(db, integrationId),
    local = await source(db, preview.fileId, roots());
  if (config.revision !== preview.configRevision || local.revision !== preview.sourceRevision)
    changed();
  let remote: Awaited<ReturnType<ReaderProgressRead>>;
  try {
    remote = await read(integrationId, preview.remoteId, signal);
  } catch {
    signal?.throwIfAborted();
    changed();
  }
  if (!exactRemote(config.kind, config, local, remote, preview.remoteId)) changed();
  signal?.throwIfAborted();
  try {
    await db.transaction().execute(async (trx) => {
      await authorize(trx);
      signal?.throwIfAborted();
      if (
        preview.expires <= Date.now() ||
        (await configuration(trx, integrationId)).revision !== preview.configRevision ||
        (await source(trx, preview.fileId, roots())).revision !== preview.sourceRevision ||
        digest(await binding(trx, integrationId, preview.fileId)) !== digest(preview.existing)
      )
        changed();
      const now = nowIso(),
        values = {
          remote_item_id: preview.remoteId,
          account_id: config.userId,
          config_revision: preview.configRevision,
          source_revision: preview.sourceRevision,
          updated_at: now,
        };
      if (preview.existing) {
        const old = preview.existing;
        const updated = await trx
          .updateTable("reader_item_bindings")
          .set(values)
          .where("integration_id", "=", integrationId)
          .where("file_asset_id", "=", preview.fileId)
          .where("remote_item_id", "=", old.remote_item_id)
          .where("account_id", "=", old.account_id)
          .where("config_revision", "=", old.config_revision)
          .where("source_revision", "=", old.source_revision)
          .where("updated_at", "=", old.updated_at)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1) changed();
      } else
        await trx
          .insertInto("reader_item_bindings")
          .values({
            integration_id: integrationId,
            file_asset_id: preview.fileId,
            created_at: now,
            ...values,
          })
          .execute();
      await authorize(trx);
      signal?.throwIfAborted();
      if (
        (await configuration(trx, integrationId)).revision !== preview.configRevision ||
        (await source(trx, preview.fileId, roots())).revision !== preview.sourceRevision
      )
        changed();
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      [
        "23505",
        "SQLITE_CONSTRAINT_PRIMARYKEY",
        "SQLITE_CONSTRAINT_UNIQUE",
        "SQLITE_CONSTRAINT",
      ].includes(String(error.code))
    )
      changed();
    throw error;
  }
  previews.delete(token);
  return { integrationId, fileAssetId: preview.fileId, bound: true };
}
export async function readReaderProgress(
  db: Db,
  integrationId: string,
  fileId: string,
  roots: () => RegisteredRoot[],
  read: ReaderProgressRead,
  signal?: AbortSignal
) {
  const empty = (reasonCode: string) => ({
    integrationId,
    fileAssetId: fileId,
    reasonCode,
    source: null,
    progress: progress(null),
  });
  try {
    signal?.throwIfAborted();
    const config = await configuration(db, integrationId),
      local = await source(db, fileId, roots()),
      stored = await binding(db, integrationId, fileId);
    if (!stored) return { ...empty("binding-required"), source: local.owner };
    if (
      stored.account_id !== config.userId ||
      stored.config_revision !== config.revision ||
      stored.source_revision !== local.revision
    )
      return empty("binding-needs-review");
    const remote = await read(integrationId, stored.remote_item_id, signal);
    signal?.throwIfAborted();
    if (
      (await configuration(db, integrationId)).revision !== config.revision ||
      (await source(db, fileId, roots())).revision !== local.revision ||
      digest(await binding(db, integrationId, fileId)) !== digest(stored)
    )
      return empty("binding-needs-review");
    if (!exactRemote(config.kind, config, local, remote, stored.remote_item_id))
      return empty("exact-reader-source-unverified");
    return {
      integrationId,
      fileAssetId: fileId,
      reasonCode: remote!.item.state === "unknown" ? "provider-progress-unavailable" : null,
      connection: { kind: config.kind, name: config.name },
      source: local.owner,
      progress: progress(remote!.item),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SourceUnknown) return empty(error.reasonCode);
    return empty("reader-unavailable");
  }
}
export function readerSourceError(error: unknown): never {
  if (error instanceof SourceUnknown)
    throw new AppError(
      ErrorCode.CONFLICT,
      "Current reading source is unavailable. Refresh and review the configured library.",
      409
    );
  throw error;
}
