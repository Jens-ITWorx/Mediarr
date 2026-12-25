import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { lockQualityProfileReferences, nowIso, sql, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  defaultVideoRoots,
  resolveVideoRoots,
  withRepresentationWrite,
  type RepresentationSlot,
} from "@mediarr/domain";
import {
  lstatSourceIdentity,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  type SourceObjectIdentity,
  type StatIdentity,
} from "@mediarr/storage";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";

const VIDEO_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"]);
const MAX_NFO_BYTES = 256 * 1024;
// Session-scoped and global across Movie roots: provider aliases are global canonical identity,
// so per-root locks cannot serialize two roots claiming the same TMDB/IMDb identity. Acquire this
// before BEGIN so a waiter cannot establish a stale SERIALIZABLE snapshot while it is blocked.
const POSTGRES_MOVIE_RECONSTRUCTION_LOCK = 0x4d524543; // "MREC"

export interface MovieReconstructionSelection {
  rootId: string;
  relativePath: string;
  candidateId: string;
  representationProfileId: string;
  slotKey: string;
  /**
   * Library import (owner decision 2026-12-16): the operator confirmed this TMDB movie for a folder
   * without an NFO. When set, the identity comes from TMDB instead of a local NFO.
   */
  tmdbId?: string;
}

/** What TMDB says about a confirmed movie id; looked up before any write fence is taken. */
export interface MovieTmdbIdentity {
  title: string;
  year: number | null;
  imdbId: string | null;
}

export interface MovieReconstructionAlias {
  provider: "tmdb" | "imdb";
  namespace: "movie";
  value: string;
}

export interface MovieReconstructionPreview {
  status: "ready";
  identity: {
    title: string;
    year: number;
    aliases: MovieReconstructionAlias[];
  };
  selection: {
    representationProfileId: string;
    slotKey: string;
    rootFolderId: string;
    qualityProfileId: string | null;
  };
  source: { rootId: string; relativePath: string; nfoRelativePath: string | null };
  mediaSha256: string;
  nfoSha256: string | null;
  previewToken: string;
  mediaBytesMutated: false;
}

export interface MovieReconstructionResult {
  status: "reconstructed" | "already-reconstructed";
  identity: { title: string; year: number };
  selection: MovieReconstructionPreview["selection"];
  source: MovieReconstructionPreview["source"];
  mediaSha256: string;
  nfoSha256: string | null;
  mediaBytesMutated: false;
}

interface LiveEvidence {
  root: RegisteredRoot;
  mediaPath: string;
  nfoRelativePath: string | null;
  mediaIdentity: StatIdentity;
  nfoIdentity: StatIdentity | null;
  existingFileAssetIds: string[];
  identity: MovieReconstructionPreview["identity"];
  slot: RepresentationSlot;
  rootFolderId: string;
  mediaSha256: string;
  nfoSha256: string | null;
}

export class MovieReconstructionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MovieReconstructionError";
  }
}

export class MovieReconstructionService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly databaseDriver: "sqlite" | "postgres" = "sqlite",
    private readonly tmdbMovie?: (tmdbId: string) => Promise<MovieTmdbIdentity>
  ) {}

  async preview(input: MovieReconstructionSelection): Promise<MovieReconstructionPreview> {
    const confirmed = await this.#confirmedTmdbIdentity(input);
    const evidence = await this.#evidence(input, false, this.db, confirmed);
    return this.#publicPreview(input, evidence);
  }

  /** The TMDB identity the operator confirmed, or null when the local NFO is the authority. */
  async #confirmedTmdbIdentity(
    input: MovieReconstructionSelection
  ): Promise<MovieReconstructionPreview["identity"] | null> {
    if (input.tmdbId === undefined) return null;
    if (!/^[1-9][0-9]{0,15}$/.test(input.tmdbId))
      throw new MovieReconstructionError("Choose a valid TMDB movie.");
    if (!this.tmdbMovie)
      throw new MovieReconstructionError("TMDB lookup is not available for library import.");
    const found = await this.tmdbMovie(input.tmdbId).catch((error: unknown) => {
      if (error instanceof MovieReconstructionError) throw error;
      throw new MovieReconstructionError("TMDB could not confirm this movie right now; try again.");
    });
    const title = found.title.trim();
    if (!title || found.year === null || !Number.isSafeInteger(found.year))
      throw new MovieReconstructionError(
        "TMDB has no title and release year for this movie, so it cannot be matched safely."
      );
    const aliases: MovieReconstructionAlias[] = [
      { provider: "tmdb", namespace: "movie", value: input.tmdbId },
    ];
    if (found.imdbId) aliases.push({ provider: "imdb", namespace: "movie", value: found.imdbId });
    return { title, year: found.year, aliases: aliases.sort(compareAliases) };
  }

  async apply(
    input: MovieReconstructionSelection & {
      previewToken: string;
      actorId?: string | null;
      correlationId?: string | null;
    }
  ): Promise<MovieReconstructionResult> {
    // TMDB is read before the writer fence: no network call happens inside the transaction.
    const confirmed = await this.#confirmedTmdbIdentity(input);
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<MovieReconstructionResult> => {
        const transaction = db.transaction();
        const serialized =
          this.databaseDriver === "postgres"
            ? transaction.setIsolationLevel("serializable")
            : transaction;
        return serialized.execute(async (trx) => {
          await withRepresentationWrite(trx, async () => undefined);
          if (this.databaseDriver === "postgres") {
            await trx
              .selectFrom("root_folders")
              .select("id")
              .where("domain", "=", "movie")
              .where("path", "=", this.#rootPath(input.rootId))
              .forUpdate()
              .execute();
          }

          // Re-read the directory, NFO, object identities and complete hashes only after the writer
          // fence is held. The reviewed token therefore fences exactly the evidence being committed.
          const evidence = await this.#evidence(input, true, trx, confirmed);
          const reviewed = this.#publicPreview(input, evidence);
          if (reviewed.previewToken !== input.previewToken)
            throw new MovieReconstructionError(
              "The reviewed Movie, NFO, profile or slot evidence changed; preview again."
            );

          const aliasRows = await trx
            .selectFrom("external_aliases")
            .select(["identity_id", "provider", "namespace", "value"])
            .where((eb) =>
              eb.or(
                evidence.identity.aliases.map((alias) =>
                  eb.and([
                    eb("provider", "=", alias.provider),
                    eb("namespace", "=", alias.namespace),
                    eb("value", "=", alias.value),
                  ])
                )
              )
            )
            .execute();
          if (aliasRows.length > 0) {
            const prior = await this.#idempotentResult(trx, reviewed, evidence, aliasRows);
            if (prior) return prior;
            throw new MovieReconstructionError(
              confirmed
                ? "This TMDB movie is already in the library; bind the file to it instead."
                : "An authoritative NFO provider identity is already registered to different evidence."
            );
          }
          if (evidence.existingFileAssetIds.length > 0)
            throw new MovieReconstructionError(
              "The selected Movie already has file inventory or physical-file evidence; use normal recovery."
            );

          await lockQualityProfileReferences(trx, [evidence.slot.qualityProfileId]);
          const now = nowIso();
          const identityId = randomUUID();
          const editionId = randomUUID();
          const representationId = randomUUID();
          const fileAssetId = randomUUID();
          await trx
            .insertInto("media_identities")
            .values({ id: identityId, kind: "movie", created_at: now, updated_at: now })
            .execute();
          await trx
            .insertInto("movies")
            .values({
              identity_id: identityId,
              title: evidence.identity.title,
              sort_title: evidence.identity.title.toLowerCase(),
              year: evidence.identity.year,
              status: "unknown",
              monitored: 1,
              monitor_policy: null,
              representation_profile_id: input.representationProfileId,
              // rebuilt from existing media: keep the pre-0131 rule (owner decision 2026-10-28)
              minimum_availability: "legacy_status",
              added_at: now,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("external_aliases")
            .values(
              evidence.identity.aliases.map((alias) => ({
                id: randomUUID(),
                identity_id: identityId,
                provider: alias.provider,
                namespace: alias.namespace,
                value: alias.value,
                confidence: 1,
                verified_at: now,
                created_at: now,
              }))
            )
            .execute();
          await trx
            .insertInto("movie_editions")
            .values({
              id: editionId,
              movie_identity_id: identityId,
              name: null,
              is_default: 1,
              created_at: now,
            })
            .execute();
          await trx
            .insertInto("movie_representations")
            .values({
              id: representationId,
              edition_id: editionId,
              slot_key: input.slotKey,
              quality_profile_id: evidence.slot.qualityProfileId,
              root_folder_id: evidence.slot.rootFolderId,
              monitored: 1,
              status: "filled",
              created_at: now,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("file_assets")
            .values({
              id: fileAssetId,
              path: evidence.mediaPath,
              size_bytes: evidence.mediaIdentity.sizeBytes,
              mtime: evidence.mediaIdentity.mtime,
              media_info: null,
              discovered_at: now,
              verified_at: now,
              missing_since: null,
              created_at: now,
              updated_at: now,
              device_id: evidence.mediaIdentity.deviceId,
              inode: evidence.mediaIdentity.inode,
              link_count: evidence.mediaIdentity.linkCount,
              quick_hash: null,
              import_quality: null,
              post_processing_until: null,
            })
            .execute();
          await trx
            .insertInto("movie_representation_files")
            .values({ representation_id: representationId, file_asset_id: fileAssetId })
            .execute();
          await trx
            .insertInto("movie_edition_files")
            .values({ edition_id: editionId, file_asset_id: fileAssetId })
            .execute();
          const ownership = await new OwnershipGraph(trx).ingestLibraryFile(
            fileAssetId,
            evidence.mediaPath,
            evidence.mediaIdentity
          );
          if (!ownership.physicalFileId)
            throw new MovieReconstructionError(
              "Movie ownership could not be fenced to the selected physical file."
            );

          const eventId = randomUUID();
          const auditPayload = {
            version: 2,
            eventId,
            previewToken: reviewed.previewToken,
            actorUserId: input.actorId ?? null,
            identityId,
            editionId,
            representationId,
            fileAssetId,
            physicalFileId: ownership.physicalFileId,
            identity: reviewed.identity,
            selection: reviewed.selection,
            source: reviewed.source,
            mediaSha256: reviewed.mediaSha256,
            nfoSha256: reviewed.nfoSha256,
            mediaEvidence: identityFence(evidence.mediaIdentity),
            nfoEvidence: evidence.nfoIdentity ? identityFence(evidence.nfoIdentity) : null,
            identitySource: confirmed ? "tmdb" : "nfo",
            mediaBytesMutated: false,
          };
          await trx
            .insertInto("events")
            .values({
              id: eventId,
              type: "recovery.movie.reconstructed",
              occurred_at: now,
              correlation_id: input.correlationId ?? null,
              resource_ref: `movie:${identityId}`,
              job_id: null,
              payload: JSON.stringify(auditPayload),
            })
            .execute();

          return this.#result("reconstructed", reviewed);
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_MOVIE_RECONSTRUCTION_LOCK})`.execute(
          connection
        );
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_MOVIE_RECONSTRUCTION_LOCK})`.execute(
            connection
          );
        }
      });
    });
  }

  async #evidence(
    input: MovieReconstructionSelection,
    allowExistingAliases = false,
    db: Db = this.db,
    confirmed: MovieReconstructionPreview["identity"] | null = null
  ): Promise<LiveEvidence> {
    const root = this.roots().find(
      (candidate) =>
        candidate.id === input.rootId &&
        candidate.kind === "library" &&
        candidate.domain === "movie"
    );
    if (!root) throw new MovieReconstructionError("Select a registered Movie library root.");

    const requested = path.join(root.path, input.relativePath);
    const contained = await containPath(requested, [root]).catch(() => null);
    if (
      !contained ||
      contained.root.id !== root.id ||
      normalizeRelative(contained.relativePath) !== input.relativePath
    )
      throw new MovieReconstructionError("Movie source containment changed; rescan the root.");
    if (!VIDEO_EXTENSIONS.has(path.extname(contained.realPath).toLowerCase()))
      throw new MovieReconstructionError("The selected source is not a supported Movie video.");

    const mediaIdentity = await regularFileIdentity(contained.realPath, "Movie source");
    if (candidateId(root.id, input.relativePath, mediaIdentity) !== input.candidateId)
      throw new MovieReconstructionError("Movie source evidence changed; rescan the root.");
    const existingFileAssetIds = (
      await db
        .selectFrom("file_assets")
        .select("id")
        .where((eb) =>
          eb.or([
            eb("path", "=", contained.realPath),
            eb.and([
              eb("device_id", "=", mediaIdentity.deviceId),
              eb("inode", "=", mediaIdentity.inode),
            ]),
          ])
        )
        .orderBy("id")
        .execute()
    ).map((row) => row.id);
    if (!allowExistingAliases && existingFileAssetIds.length > 0)
      throw new MovieReconstructionError(
        "The selected Movie already has file inventory or physical-file evidence; use normal recovery."
      );

    const directoryEntries = await fs
      .readdir(path.dirname(contained.realPath), { withFileTypes: true })
      .catch(() => {
        throw new MovieReconstructionError(
          "Movie candidate directory cannot be revalidated safely."
        );
      });
    const videoNames = directoryEntries
      .filter((entry) => VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => entry.name);
    if (videoNames.length !== 1 || videoNames[0] !== path.basename(contained.realPath))
      throw new MovieReconstructionError(
        "Reconstruction requires exactly one video in the candidate directory."
      );
    let nfoContained: Awaited<ReturnType<typeof containPath>> | null = null;
    let nfoIdentity: StatIdentity | null = null;
    let nfoText: { sha256: string } | null = null;
    let identity: MovieReconstructionPreview["identity"];
    if (confirmed) {
      // Library import: the operator confirmed a TMDB movie; a local NFO is neither needed nor read.
      identity = confirmed;
    } else {
      const nfoNames = directoryEntries
        .filter((entry) => path.extname(entry.name).toLowerCase() === ".nfo")
        .map((entry) => entry.name);
      if (nfoNames.length !== 1)
        throw new MovieReconstructionError(
          "Reconstruction requires exactly one authoritative NFO in the candidate directory."
        );
      const expectedNames = new Set([
        "movie.nfo",
        `${path.basename(contained.realPath, path.extname(contained.realPath))}.nfo`.toLowerCase(),
      ]);
      if (!expectedNames.has(nfoNames[0]!.toLowerCase()))
        throw new MovieReconstructionError(
          "The authoritative NFO must be movie.nfo or share the video's basename."
        );

      const nfoPath = path.join(path.dirname(contained.realPath), nfoNames[0]!);
      nfoContained = await containPath(nfoPath, [root]).catch(() => null);
      if (!nfoContained || nfoContained.root.id !== root.id)
        throw new MovieReconstructionError("NFO containment changed; rescan the root.");
      nfoIdentity = await regularFileIdentity(nfoContained.realPath, "Movie NFO");
      if (nfoIdentity.sizeBytes > MAX_NFO_BYTES)
        throw new MovieReconstructionError("Movie NFO exceeds the 256 KiB safety limit.");
      const nfoSnapshot = await boundedNfoSnapshot(nfoContained.realPath, nfoIdentity);
      identity = parseMovieNfo(nfoSnapshot.text);
      nfoText = nfoSnapshot;
    }

    const profile = await new RepresentationProfileRepository(db).get(
      input.representationProfileId
    );
    if (!profile || profile.domain !== "movie")
      throw new MovieReconstructionError("Choose an explicit Movie representation profile.");
    let slot = parseSlots(JSON.stringify(profile.slots)).find(
      (candidate) => candidate.key === input.slotKey
    );
    if (!slot) throw new MovieReconstructionError("Choose a slot from the selected Movie profile.");
    const ownerIds = new Set<string>();
    for (const alias of identity.aliases) {
      const rows = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", alias.provider)
        .where("namespace", "=", alias.namespace)
        .where("value", "=", alias.value)
        .limit(2)
        .execute();
      for (const row of rows) ownerIds.add(row.identity_id);
    }
    if (ownerIds.size > 1) throw new MovieReconstructionError("VIDEO_ROOT_OWNER_AMBIGUOUS");
    const placement =
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "representation.placement")
          .executeTakeFirst()
      )?.value === "merged"
        ? "merged"
        : "split";
    const ownerId = [...ownerIds][0];
    const rootPolicy = ownerId
      ? await resolveVideoRoots(db, { domain: "movie", id: ownerId }, profile, slot.key, placement)
      : defaultVideoRoots(profile, slot.key, placement);
    slot = { ...slot, rootFolderId: rootPolicy.configuredRootFolderId };
    if (!rootPolicy.placementRootFolderId)
      throw new MovieReconstructionError("The selected Movie slot needs an explicit root folder.");
    const rootFolder = await db
      .selectFrom("root_folders")
      .select(["id", "domain", "path"])
      .where("id", "=", rootPolicy.placementRootFolderId)
      .executeTakeFirst();
    if (
      !rootFolder ||
      rootFolder.domain !== "movie" ||
      path.resolve(rootFolder.path) !== path.resolve(root.path)
    )
      throw new MovieReconstructionError(
        "The selected slot root does not match the registered Movie root."
      );

    for (const alias of identity.aliases) {
      const existing = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", alias.provider)
        .where("namespace", "=", alias.namespace)
        .where("value", "=", alias.value)
        .limit(2)
        .execute();
      if (!allowExistingAliases && existing.length > 0)
        throw new MovieReconstructionError(
          confirmed
            ? "This TMDB movie is already in the library; bind the file to it instead."
            : "An authoritative NFO provider identity is already registered; use normal recovery."
        );
    }

    const mediaSnapshot = await sourceContentSnapshot(
      contained.realPath,
      sourceIdentity(mediaIdentity)
    ).catch(() => {
      throw new MovieReconstructionError(
        "Movie source changed while its complete hash was being calculated; retry preview."
      );
    });
    const [confirmedMedia, confirmedNfo] = await Promise.all([
      regularFileIdentity(contained.realPath, "Movie source"),
      nfoContained ? regularFileIdentity(nfoContained.realPath, "Movie NFO") : null,
    ]);
    if (
      !sameIdentity(mediaIdentity, confirmedMedia) ||
      (nfoIdentity && (!confirmedNfo || !sameIdentity(nfoIdentity, confirmedNfo)))
    )
      throw new MovieReconstructionError(
        "Movie or NFO evidence changed while hashing; retry preview."
      );

    return {
      root,
      mediaPath: contained.realPath,
      nfoRelativePath: nfoContained ? normalizeRelative(nfoContained.relativePath) : null,
      mediaIdentity,
      nfoIdentity,
      existingFileAssetIds,
      identity,
      slot,
      rootFolderId: rootFolder.id,
      mediaSha256: mediaSnapshot.sha256,
      nfoSha256: nfoText?.sha256 ?? null,
    };
  }

  #publicPreview(
    input: MovieReconstructionSelection,
    evidence: LiveEvidence
  ): MovieReconstructionPreview {
    const fenced = {
      version: 1,
      rootId: input.rootId,
      relativePath: input.relativePath,
      candidateId: input.candidateId,
      representationProfileId: input.representationProfileId,
      slotKey: input.slotKey,
      rootFolderId: evidence.rootFolderId,
      qualityProfileId: evidence.slot.qualityProfileId,
      nfoRelativePath: evidence.nfoRelativePath,
      identity: evidence.identity,
      media: { sha256: evidence.mediaSha256, ...identityFence(evidence.mediaIdentity) },
      nfo: evidence.nfoIdentity
        ? { sha256: evidence.nfoSha256, ...identityFence(evidence.nfoIdentity) }
        : null,
    };
    const previewToken = createHash("sha256").update(JSON.stringify(fenced)).digest("base64url");
    return {
      status: "ready",
      identity: evidence.identity,
      selection: {
        representationProfileId: input.representationProfileId,
        slotKey: input.slotKey,
        rootFolderId: evidence.rootFolderId,
        qualityProfileId: evidence.slot.qualityProfileId,
      },
      source: {
        rootId: input.rootId,
        relativePath: input.relativePath,
        nfoRelativePath: evidence.nfoRelativePath,
      },
      mediaSha256: evidence.mediaSha256,
      nfoSha256: evidence.nfoSha256,
      previewToken,
      mediaBytesMutated: false,
    };
  }

  async #idempotentResult(
    db: Db,
    reviewed: MovieReconstructionPreview,
    evidence: LiveEvidence,
    aliasRows: Array<{ identity_id: string; provider: string; namespace: string; value: string }>
  ): Promise<MovieReconstructionResult | null> {
    const identityIds = new Set(aliasRows.map((row) => row.identity_id));
    if (aliasRows.length !== reviewed.identity.aliases.length || identityIds.size !== 1)
      return null;
    const identityId = [...identityIds][0]!;
    const events = await db
      .selectFrom("events")
      .select(["id", "resource_ref", "payload"])
      .where("type", "=", "recovery.movie.reconstructed")
      .where("resource_ref", "=", `movie:${identityId}`)
      .orderBy("occurred_at", "desc")
      .execute();
    if (events.length !== 1) return null;
    const event = events[0]!;
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(event.payload);
      if (!isRecord(parsed)) return null;
      payload = parsed;
      if (
        payload.version !== 2 ||
        payload.eventId !== event.id ||
        event.resource_ref !== `movie:${identityId}` ||
        payload.identityId !== identityId ||
        typeof payload.editionId !== "string" ||
        typeof payload.representationId !== "string" ||
        typeof payload.fileAssetId !== "string" ||
        typeof payload.physicalFileId !== "string" ||
        !(payload.actorUserId === null || typeof payload.actorUserId === "string") ||
        payload.previewToken !== reviewed.previewToken ||
        payload.mediaSha256 !== reviewed.mediaSha256 ||
        payload.nfoSha256 !== reviewed.nfoSha256 ||
        payload.mediaBytesMutated !== false ||
        !sameJson(payload.identity, reviewed.identity) ||
        !sameJson(payload.selection, reviewed.selection) ||
        !sameJson(payload.source, reviewed.source) ||
        !sameJson(payload.mediaEvidence, identityFence(evidence.mediaIdentity)) ||
        !sameJson(
          payload.nfoEvidence,
          evidence.nfoIdentity ? identityFence(evidence.nfoIdentity) : null
        )
      )
        return null;
    } catch {
      return null;
    }

    const root = this.roots().find(
      (candidate) =>
        candidate.id === reviewed.source.rootId &&
        candidate.kind === "library" &&
        candidate.domain === "movie"
    );
    if (!root) return null;
    const expectedMediaPath = path.resolve(root.path, ...reviewed.source.relativePath.split("/"));
    if (
      path.resolve(evidence.mediaPath) !== expectedMediaPath ||
      path.resolve(evidence.root.path) !== path.resolve(root.path)
    )
      return null;

    const editionId = payload.editionId as string;
    const representationId = payload.representationId as string;
    const fileAssetId = payload.fileAssetId as string;
    const physicalFileId = payload.physicalFileId as string;
    const [
      identity,
      movie,
      allAliases,
      editions,
      representations,
      asset,
      representationFiles,
      editionFiles,
      claims,
    ] = await Promise.all([
      db
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "=", identityId)
        .executeTakeFirst(),
      db.selectFrom("movies").selectAll().where("identity_id", "=", identityId).executeTakeFirst(),
      db
        .selectFrom("external_aliases")
        .select(["provider", "namespace", "value", "confidence", "verified_at"])
        .where("identity_id", "=", identityId)
        .execute(),
      db
        .selectFrom("movie_editions")
        .selectAll()
        .where("movie_identity_id", "=", identityId)
        .execute(),
      db
        .selectFrom("movie_representations")
        .selectAll()
        .where("edition_id", "=", editionId)
        .execute(),
      db.selectFrom("file_assets").selectAll().where("id", "=", fileAssetId).executeTakeFirst(),
      db
        .selectFrom("movie_representation_files")
        .selectAll()
        .where("representation_id", "=", representationId)
        .execute(),
      db
        .selectFrom("movie_edition_files")
        .selectAll()
        .where("edition_id", "=", editionId)
        .execute(),
      db
        .selectFrom("ownership_claims as claim")
        .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
        .select([
          "claim.physical_file_id as physicalFileId",
          "claim.owner_kind as ownerKind",
          "claim.owner_ref as ownerRef",
          "claim.path as claimPath",
          "claim.active as active",
          "claim.removed_at as removedAt",
          "physical.device_id as deviceId",
          "physical.inode as inode",
          "physical.size_bytes as sizeBytes",
          "physical.link_count as linkCount",
        ])
        .where("claim.owner_kind", "=", "library")
        .where("claim.owner_ref", "=", fileAssetId)
        .execute(),
    ]);

    const expectedAliases = reviewed.identity.aliases.map(({ provider, namespace, value }) => ({
      provider,
      namespace,
      value,
    }));
    const actualAliases = allAliases
      .map(({ provider, namespace, value }) => ({ provider, namespace, value }))
      .sort(compareAliases);
    if (
      !identity ||
      identity.kind !== "movie" ||
      evidence.existingFileAssetIds.length !== 1 ||
      evidence.existingFileAssetIds[0] !== fileAssetId ||
      !movie ||
      movie.title !== reviewed.identity.title ||
      movie.sort_title !== reviewed.identity.title.toLowerCase() ||
      movie.year !== reviewed.identity.year ||
      movie.status !== "unknown" ||
      movie.monitored !== 1 ||
      movie.monitor_policy !== null ||
      movie.representation_profile_id !== reviewed.selection.representationProfileId ||
      allAliases.some((alias) => alias.confidence !== 1 || alias.verified_at === null) ||
      !sameJson(actualAliases, expectedAliases.slice().sort(compareAliases)) ||
      editions.length !== 1 ||
      editions[0]!.id !== editionId ||
      editions[0]!.name !== null ||
      editions[0]!.is_default !== 1 ||
      representations.length !== 1 ||
      representations[0]!.id !== representationId ||
      representations[0]!.slot_key !== reviewed.selection.slotKey ||
      representations[0]!.quality_profile_id !== reviewed.selection.qualityProfileId ||
      representations[0]!.root_folder_id !== evidence.slot.rootFolderId ||
      representations[0]!.monitored !== 1 ||
      representations[0]!.status !== "filled" ||
      !asset ||
      path.resolve(asset.path) !== expectedMediaPath ||
      asset.size_bytes !== evidence.mediaIdentity.sizeBytes ||
      asset.mtime !== evidence.mediaIdentity.mtime ||
      asset.device_id !== evidence.mediaIdentity.deviceId ||
      asset.inode !== evidence.mediaIdentity.inode ||
      asset.link_count !== evidence.mediaIdentity.linkCount ||
      asset.missing_since !== null ||
      representationFiles.length !== 1 ||
      representationFiles[0]!.file_asset_id !== fileAssetId ||
      editionFiles.length !== 1 ||
      editionFiles[0]!.file_asset_id !== fileAssetId ||
      claims.length !== 1 ||
      claims[0]!.physicalFileId !== physicalFileId ||
      claims[0]!.ownerKind !== "library" ||
      claims[0]!.ownerRef !== fileAssetId ||
      path.resolve(claims[0]!.claimPath) !== expectedMediaPath ||
      claims[0]!.active !== 1 ||
      claims[0]!.removedAt !== null ||
      claims[0]!.deviceId !== evidence.mediaIdentity.deviceId ||
      claims[0]!.inode !== evidence.mediaIdentity.inode ||
      claims[0]!.sizeBytes !== evidence.mediaIdentity.sizeBytes ||
      claims[0]!.linkCount !== evidence.mediaIdentity.linkCount
    )
      return null;
    return this.#result("already-reconstructed", reviewed);
  }

  #result(
    status: MovieReconstructionResult["status"],
    reviewed: MovieReconstructionPreview
  ): MovieReconstructionResult {
    return {
      status,
      identity: { title: reviewed.identity.title, year: reviewed.identity.year },
      selection: reviewed.selection,
      source: reviewed.source,
      mediaSha256: reviewed.mediaSha256,
      nfoSha256: reviewed.nfoSha256,
      mediaBytesMutated: false,
    };
  }

  #rootPath(rootId: string): string {
    const root = this.roots().find(
      (candidate) =>
        candidate.id === rootId && candidate.kind === "library" && candidate.domain === "movie"
    );
    if (!root) throw new MovieReconstructionError("Select a registered Movie library root.");
    return root.path;
  }

  async #serializeWriter<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.writerTail;
    let release!: () => void;
    this.writerTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

function parseSlots(serialized: string): RepresentationSlot[] {
  try {
    const value: unknown = JSON.parse(serialized);
    if (!Array.isArray(value)) throw new Error("not an array");
    return value.filter(
      (slot): slot is RepresentationSlot =>
        Boolean(slot) &&
        typeof slot === "object" &&
        typeof (slot as { key?: unknown }).key === "string"
    );
  } catch {
    throw new MovieReconstructionError("The selected Movie profile has invalid slot data.");
  }
}

function parseMovieNfo(xml: string): MovieReconstructionPreview["identity"] {
  const source = xml.replace(/^\uFEFF/, "");
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source))
    throw new MovieReconstructionError("Movie NFO declarations and entities are not allowed.");
  const withoutDeclaration = source.replace(/^\s*<\?xml\s[^?]*\?>/i, "");
  const root = /^\s*<movie(?:\s[^>]*)?>([\s\S]*)<\/movie>\s*$/i.exec(withoutDeclaration);
  if (!root || /<\/?movie(?:\s|>)/i.test(root[1]!))
    throw new MovieReconstructionError("Movie NFO must contain exactly one <movie> root.");
  const title = oneTag(root[1]!, "title");
  const yearText = oneTag(root[1]!, "year");
  if (!title.trim()) throw new MovieReconstructionError("Movie NFO needs a non-empty title.");
  if (!/^\d{4}$/.test(yearText))
    throw new MovieReconstructionError("Movie NFO needs a valid year.");
  const year = Number(yearText);
  if (year < 1878 || year > 2100)
    throw new MovieReconstructionError("Movie NFO year is outside the supported range.");

  const aliases: MovieReconstructionAlias[] = [];
  const seen = new Map<string, string>();
  const uniqueIds = /<uniqueid\b([^>]*)>([\s\S]*?)<\/uniqueid>/gi;
  let match: RegExpExecArray | null;
  while ((match = uniqueIds.exec(root[1]!))) {
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(match[1]!)?.[1]?.toLowerCase();
    if (type !== "tmdb" && type !== "imdb") continue;
    const value = decodeXmlText(match[2]!).trim();
    if (type === "tmdb" && !/^[1-9]\d{0,11}$/.test(value))
      throw new MovieReconstructionError("Movie NFO contains an invalid TMDB identity.");
    if (type === "imdb" && !/^tt\d{5,12}$/.test(value))
      throw new MovieReconstructionError("Movie NFO contains an invalid IMDb identity.");
    const prior = seen.get(type);
    if (prior && prior !== value)
      throw new MovieReconstructionError("Movie NFO contains conflicting provider identities.");
    if (!prior) {
      seen.set(type, value);
      aliases.push({ provider: type, namespace: "movie", value });
    }
  }
  if (aliases.length === 0)
    throw new MovieReconstructionError("Movie NFO needs an explicit TMDB or IMDb identity.");
  aliases.sort((left, right) =>
    left.provider === "tmdb" ? -1 : right.provider === "tmdb" ? 1 : 0
  );
  return { title: title.trim(), year, aliases };
}

function oneTag(source: string, tag: string): string {
  const expression = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1)
    throw new MovieReconstructionError(`Movie NFO needs exactly one <${tag}> value.`);
  return decodeXmlText(matches[0]![1]!);
}

function decodeXmlText(value: string): string {
  if (/<[^>]+>/.test(value))
    throw new MovieReconstructionError("Movie NFO identity fields must contain plain text only.");
  if (/&(?!(?:amp|lt|gt|quot|apos);)/i.test(value))
    throw new MovieReconstructionError("Movie NFO contains an unsupported XML entity.");
  return value.replace(/&(amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const decoded: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    return decoded[entity.toLowerCase()]!;
  });
}

async function regularFileIdentity(filePath: string, label: string): Promise<StatIdentity> {
  const [object, identity] = await Promise.all([
    lstatSourceIdentity(filePath),
    statIdentity(filePath),
  ]).catch(() => {
    throw new MovieReconstructionError(`${label} cannot be revalidated safely.`);
  });
  if (
    object.type !== "file" ||
    object.deviceId !== identity.deviceId ||
    object.inode !== identity.inode ||
    object.sizeBytes !== identity.sizeBytes
  )
    throw new MovieReconstructionError(`${label} must be one ordinary, non-symlink file.`);
  return identity;
}

async function boundedNfoSnapshot(
  filePath: string,
  expected: StatIdentity
): Promise<{ text: string; sha256: string }> {
  const expectedSource = sourceIdentity(expected);
  const pathObject = await lstatSourceIdentity(filePath).catch(() => null);
  if (!pathObject || !sameSourceIdentity(pathObject, expectedSource))
    throw new MovieReconstructionError("Movie NFO changed before it could be read; retry preview.");

  const handle = await fs.open(filePath, "r").catch(() => null);
  if (!handle) throw new MovieReconstructionError("Movie NFO cannot be revalidated safely.");
  try {
    const before = await handle.stat({ bigint: true });
    const opened: SourceObjectIdentity = {
      deviceId: String(before.dev),
      inode: String(before.ino),
      type: before.isFile() ? "file" : before.isDirectory() ? "dir" : "other",
      sizeBytes: Number(before.size),
    };
    if (
      !sameSourceIdentity(opened, expectedSource) ||
      new Date(Number(before.mtimeMs)).toISOString() !== expected.mtime ||
      Number(before.nlink) !== expected.linkCount
    )
      throw new MovieReconstructionError(
        "Movie NFO changed before it could be read; retry preview."
      );
    if (opened.sizeBytes > MAX_NFO_BYTES)
      throw new MovieReconstructionError("Movie NFO exceeds the 256 KiB safety limit.");

    const bytes = Buffer.alloc(opened.sizeBytes);
    let position = 0;
    while (position < bytes.length) {
      const result = await handle.read(bytes, position, bytes.length - position, position);
      if (result.bytesRead === 0) break;
      position += result.bytesRead;
    }
    const overflow = Buffer.alloc(1);
    const overflowRead = await handle.read(overflow, 0, 1, position);
    const after = await handle.stat({ bigint: true });
    if (
      position !== bytes.length ||
      overflowRead.bytesRead !== 0 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.nlink !== after.nlink ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new MovieReconstructionError(
        "Movie NFO changed while it was being read; retry preview."
      );

    const finalPathObject = await lstatSourceIdentity(filePath).catch(() => null);
    if (!finalPathObject || !sameSourceIdentity(finalPathObject, expectedSource))
      throw new MovieReconstructionError(
        "Movie NFO path changed while it was being read; retry preview."
      );

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new MovieReconstructionError("Movie NFO must be valid UTF-8 text.");
    }
    return { text, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

function sourceIdentity(identity: StatIdentity): SourceObjectIdentity {
  return {
    deviceId: identity.deviceId,
    inode: identity.inode,
    type: "file",
    sizeBytes: identity.sizeBytes,
  };
}

function sameSourceIdentity(left: SourceObjectIdentity, right: SourceObjectIdentity): boolean {
  return (
    left.type === "file" &&
    right.type === "file" &&
    left.deviceId === right.deviceId &&
    left.inode === right.inode &&
    left.sizeBytes === right.sizeBytes
  );
}

function candidateId(rootId: string, relativePath: string, identity: StatIdentity): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        rootId,
        relativePath,
        deviceId: identity.deviceId,
        inode: identity.inode,
        sizeBytes: identity.sizeBytes,
        mtime: identity.mtime,
      })
    )
    .digest("base64url");
}

function identityFence(identity: StatIdentity) {
  return {
    deviceId: identity.deviceId,
    inode: identity.inode,
    sizeBytes: identity.sizeBytes,
    mtime: identity.mtime,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function compareAliases(
  left: { provider: string; namespace: string; value: string },
  right: { provider: string; namespace: string; value: string }
): number {
  return `${left.provider}\u0000${left.namespace}\u0000${left.value}`.localeCompare(
    `${right.provider}\u0000${right.namespace}\u0000${right.value}`
  );
}

function sameIdentity(left: StatIdentity, right: StatIdentity): boolean {
  return (
    left.deviceId === right.deviceId &&
    left.inode === right.inode &&
    left.sizeBytes === right.sizeBytes &&
    left.mtime === right.mtime
  );
}

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}
