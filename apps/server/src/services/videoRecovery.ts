import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, sql, type Db } from "@mediarr/database";
import { discoveryCursorKey } from "./discoveryCursorKey.js";
import {
  lstatSourceIdentity,
  OwnershipGraph,
  statIdentity,
  type StatIdentity,
} from "@mediarr/storage";
import {
  containPath,
  discover,
  type ImportCandidate,
  type RegisteredRoot,
} from "@mediarr/workbench";

const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"];
export type VideoRecoveryDomain = "movie" | "series";

export interface VideoRecoveryCandidate {
  id: string;
  rootId: string;
  domain: VideoRecoveryDomain;
  relativePath: string;
  sizeBytes: number;
  mtime: string;
  status: "available" | "registered" | "review";
  title: string | null;
  confidence: number;
  reason: string | null;
  evidence: { signal: string; detail: string; weight: number }[];
  fields: Record<string, unknown>;
}

export interface VideoRecoveryPage {
  root: { id: string; domain: VideoRecoveryDomain; path: string };
  candidates: VideoRecoveryCandidate[];
  cursor: string | null;
  scannedEntries: number;
  skipped: number;
}

export interface VideoRecoveryTarget {
  id: string;
  domain: VideoRecoveryDomain;
  label: string;
  detail: string;
  available: boolean;
}

export interface VideoRecoveryBindResult {
  status: "bound" | "already-bound";
  domain: VideoRecoveryDomain;
  targetId: string;
  targetIds: string[];
  fileAssetId: string;
  mediaBytesMutated: false;
}

type Analyze = (
  paths: string[],
  options: {
    domain: "movie" | "episode";
    repairReason: string;
    /** Discovery may skip full-decode integrity; bind always omits this and therefore verifies fully. */
    verifyIntegrity?: boolean;
  }
) => Promise<ImportCandidate[]>;

interface LiveCandidate {
  root: RegisteredRoot;
  absolutePath: string;
  relativePath: string;
  identity: StatIdentity;
  analyzed: ImportCandidate;
  id: string;
}

interface MovieTargetState {
  domain: "movie";
  id: string;
  editionId: string;
  editionName: string | null;
  title: string;
  year: number | null;
  slotKey: string;
  updatedAt: string;
}

interface EpisodeTargetState {
  domain: "series";
  id: string;
  seriesIdentityId: string;
  episodeIdentityId: string;
  title: string;
  season: number;
  episode: number;
  slotKey: string;
  updatedAt: string;
}

type TargetState = MovieTargetState | EpisodeTargetState;

export class VideoRecoveryService {
  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly analyze: Analyze
  ) {}

  listRoots(): { id: string; domain: VideoRecoveryDomain; path: string }[] {
    return this.#videoRoots().map((root) => ({
      id: root.id,
      domain: this.#domain(root),
      path: root.path,
    }));
  }

  async scan(rootId: string, cursor: string | null, limit = 100): Promise<VideoRecoveryPage> {
    const root = this.#root(rootId);
    const domain = this.#domain(root);
    const page = await discover(root.path, cursor, {
      roots: [root],
      limit: Math.min(250, Math.max(1, Math.trunc(limit))),
      maxEntries: 20_000,
      extensions: VIDEO_EXTENSIONS,
      cursorKey: () => discoveryCursorKey(this.db),
    });
    const candidates: VideoRecoveryCandidate[] = [];
    for (const file of page.files) {
      const identity = await statIdentity(file.path);
      const existing = await this.db
        .selectFrom("file_assets")
        .select("id")
        .where((eb) =>
          eb.or([
            eb("path", "=", file.path),
            eb.and([eb("device_id", "=", identity.deviceId), eb("inode", "=", identity.inode)]),
          ])
        )
        .executeTakeFirst();
      if (existing) {
        candidates.push({
          id: candidateId(root.id, file.relativePath, identity),
          rootId: root.id,
          domain,
          relativePath: file.relativePath,
          sizeBytes: identity.sizeBytes,
          mtime: identity.mtime,
          status: "registered",
          title: null,
          confidence: 1,
          reason: "Mediarr already has inventory or physical ownership evidence for this file.",
          evidence: [],
          fields: {},
        });
        continue;
      }
      const analyzed = (
        await this.analyze([file.path], {
          domain: domain === "series" ? "episode" : "movie",
          repairReason: "Restore/Rebuild candidate from a registered video library root.",
          verifyIntegrity: false,
        })
      )[0];
      candidates.push(toPublicCandidate(root, domain, file.relativePath, identity, analyzed));
    }
    return {
      root: { id: root.id, domain, path: root.path },
      candidates,
      cursor: page.cursor,
      scannedEntries: page.scannedEntries,
      skipped: page.skipped.length,
    };
  }

  async targets(domain: VideoRecoveryDomain, query = ""): Promise<VideoRecoveryTarget[]> {
    const search = query.trim();
    if (search.length > 160) throw new Error("Target search is too long");
    const pattern = `%${search.toLocaleLowerCase("en-US").replace(/[\\%_]/g, "\\$&")}%`;
    if (domain === "movie") {
      let statement = this.db
        .selectFrom("movie_representations as rep")
        .innerJoin("movie_editions as edition", "edition.id", "rep.edition_id")
        .innerJoin("movies as movie", "movie.identity_id", "edition.movie_identity_id")
        .select([
          "rep.id as id",
          "rep.slot_key as slotKey",
          "movie.title as title",
          "movie.year as year",
          "edition.name as editionName",
        ]);
      if (search)
        statement = statement.where(
          sql<boolean>`lower(movie.title) like ${pattern} escape ${"\\"}`
        );
      const rows = await statement
        .orderBy("movie.title")
        .orderBy("rep.slot_key")
        .limit(100)
        .execute();
      const visible = rows.slice(0, 50);
      const filled = await this.#filledRepresentationIds(
        "movie",
        visible.map((row) => row.id)
      );
      return visible.map((row) => ({
        id: row.id,
        domain,
        label: `${row.title}${row.year ? ` (${row.year})` : ""}`,
        detail: `${row.editionName ?? "Default edition"} · ${row.slotKey}`,
        available: !filled.has(row.id),
      }));
    }

    let statement = this.db
      .selectFrom("episode_representations as rep")
      .innerJoin("episodes as episode", "episode.identity_id", "rep.episode_identity_id")
      .innerJoin("series as series", "series.identity_id", "episode.series_identity_id")
      .select([
        "rep.id as id",
        "rep.slot_key as slotKey",
        "series.title as seriesTitle",
        "episode.season_number as season",
        "episode.episode_number as episode",
        "episode.title as episodeTitle",
      ]);
    if (search)
      statement = statement.where(sql<boolean>`lower(series.title) like ${pattern} escape ${"\\"}`);
    const rows = await statement
      .orderBy("series.title")
      .orderBy("episode.season_number")
      .orderBy("episode.episode_number")
      .orderBy("rep.slot_key")
      .limit(100)
      .execute();
    const visible = rows.slice(0, 50);
    const filled = await this.#filledRepresentationIds(
      "series",
      visible.map((row) => row.id)
    );
    return visible.map((row) => ({
      id: row.id,
      domain,
      label: `${row.seriesTitle} · S${pad(row.season)}E${pad(row.episode)}${row.episodeTitle ? ` · ${row.episodeTitle}` : ""}`,
      detail: row.slotKey,
      available: !filled.has(row.id),
    }));
  }

  async bind(input: {
    rootId: string;
    relativePath: string;
    candidateId: string;
    targetId?: string;
    targetIds?: string[];
    actorId?: string | null;
    correlationId?: string | null;
  }): Promise<VideoRecoveryBindResult> {
    // Full Media Truth is deliberately done BEFORE opening the DB transaction. The transaction then
    // re-proves containment + object identity and target revision immediately before canonical writes.
    const targetIds = normalizeTargetIds(input);
    const live = await this.#liveCandidate(input.rootId, input.relativePath, input.candidateId);
    const domain = this.#domain(live.root);
    const targets = await this.#targets(domain, targetIds);
    if (!targets) throw new Error("Choose existing representations in the same media domain");
    this.#assertTargetsMatch(live, targets);

    return this.db.transaction().execute(async (trx) => {
      const currentTargets = await this.#targets(domain, targetIds, trx);
      if (!currentTargets) throw new Error("A selected representation no longer exists");
      for (const [index, currentTarget] of currentTargets.entries()) {
        if (currentTarget.updatedAt !== targets[index]!.updatedAt)
          throw new Error("A selected representation changed; refresh before binding");
      }

      const currentIdentity = await this.#revalidateSourceIdentity(live, input.candidateId);
      this.#assertTargetsMatch(live, currentTargets);

      const physical = await trx
        .selectFrom("file_assets")
        .select(["id", "device_id", "inode", "size_bytes", "mtime"])
        .where((eb) =>
          eb.or([
            eb("path", "=", live.absolutePath),
            eb.and([
              eb("device_id", "=", currentIdentity.deviceId),
              eb("inode", "=", currentIdentity.inode),
            ]),
          ])
        )
        .executeTakeFirst();
      if (physical) {
        if (
          physical.device_id !== currentIdentity.deviceId ||
          physical.inode !== currentIdentity.inode ||
          physical.size_bytes !== currentIdentity.sizeBytes ||
          physical.mtime !== currentIdentity.mtime
        )
          throw new Error(
            "Existing inventory evidence does not match the current physical file; repair inventory before binding"
          );
        if (await this.#assetAttachedToTargets(trx, currentTargets, physical.id)) {
          return {
            status: "already-bound" as const,
            domain,
            targetId: targetIds[0]!,
            targetIds,
            fileAssetId: physical.id,
            mediaBytesMutated: false as const,
          };
        }
        throw new Error(
          "This physical file already belongs to another Mediarr inventory attachment"
        );
      }
      const filled = await this.#filledRepresentationIds(domain, targetIds, trx);
      if (filled.size > 0) throw new Error("A selected representation already has a current file");

      const now = nowIso();
      for (const currentTarget of currentTargets) {
        const updated =
          currentTarget.domain === "movie"
            ? await trx
                .updateTable("movie_representations")
                .set({ status: "filled", updated_at: now })
                .where("id", "=", currentTarget.id)
                .where("updated_at", "=", currentTarget.updatedAt)
                .executeTakeFirst()
            : await trx
                .updateTable("episode_representations")
                .set({ status: "filled", updated_at: now })
                .where("id", "=", currentTarget.id)
                .where("updated_at", "=", currentTarget.updatedAt)
                .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1)
          throw new Error("A selected representation changed while binding; retry after refresh");
      }

      const fileAssetId = randomUUID();
      await trx
        .insertInto("file_assets")
        .values({
          id: fileAssetId,
          path: live.absolutePath,
          size_bytes: currentIdentity.sizeBytes,
          mtime: currentIdentity.mtime,
          media_info: live.analyzed.media ? JSON.stringify(live.analyzed.media) : null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: currentIdentity.deviceId,
          inode: currentIdentity.inode,
          link_count: currentIdentity.linkCount,
          quick_hash: null,
          import_quality: importQuality(live.analyzed),
          post_processing_until: null,
        })
        .execute();

      if (domain === "movie") {
        const currentTarget = currentTargets[0] as MovieTargetState;
        await trx
          .insertInto("movie_representation_files")
          .values({ representation_id: currentTarget.id, file_asset_id: fileAssetId })
          .execute();
        await trx
          .insertInto("movie_edition_files")
          .values({ edition_id: currentTarget.editionId, file_asset_id: fileAssetId })
          .onConflict((oc) => oc.columns(["edition_id", "file_asset_id"]).doNothing())
          .execute();
      } else {
        const episodeTargets = currentTargets as EpisodeTargetState[];
        await trx
          .insertInto("episode_representation_files")
          .values(
            episodeTargets.map((target) => ({
              representation_id: target.id,
              file_asset_id: fileAssetId,
            }))
          )
          .execute();
        await trx
          .insertInto("episode_file_mappings")
          .values(
            episodeTargets.map((target) => ({
              episode_identity_id: target.episodeIdentityId,
              file_asset_id: fileAssetId,
            }))
          )
          .onConflict((oc) => oc.columns(["episode_identity_id", "file_asset_id"]).doNothing())
          .execute();
      }
      await new OwnershipGraph(trx).ingestLibraryFile(
        fileAssetId,
        live.absolutePath,
        currentIdentity
      );
      await trx
        .insertInto("events")
        .values({
          id: randomUUID(),
          type: "recovery.video.bound",
          occurred_at: now,
          correlation_id: input.correlationId ?? null,
          resource_ref: `${domain === "movie" ? "movie" : "episode"}-representation:${targetIds[0]}`,
          job_id: null,
          payload: JSON.stringify({
            actorUserId: input.actorId ?? null,
            domain,
            targetId: targetIds[0],
            targetIds,
            rootId: live.root.id,
            relativePath: live.relativePath,
            fileAssetId,
            evidence: {
              deviceId: currentIdentity.deviceId,
              inode: currentIdentity.inode,
              sizeBytes: currentIdentity.sizeBytes,
              mtime: currentIdentity.mtime,
              confidence: live.analyzed.confidence,
            },
            mediaBytesMutated: false,
          }),
        })
        .execute();

      return {
        status: "bound" as const,
        domain,
        targetId: targetIds[0]!,
        targetIds,
        fileAssetId,
        mediaBytesMutated: false as const,
      };
    });
  }

  #videoRoots(): RegisteredRoot[] {
    return this.roots().filter(
      (root) =>
        root.kind === "library" &&
        (root.domain === "movie" || root.domain === "series" || root.domain === "episode")
    );
  }

  #domain(root: RegisteredRoot): VideoRecoveryDomain {
    return root.domain === "movie" ? "movie" : "series";
  }

  #root(rootId: string): RegisteredRoot {
    const root = this.#videoRoots().find((candidate) => candidate.id === rootId);
    if (!root) throw new Error("Select a registered movie or series library root");
    return root;
  }

  async #liveCandidate(
    rootId: string,
    relativePath: string,
    expectedId: string
  ): Promise<LiveCandidate> {
    const root = this.#root(rootId);
    const { absolutePath, identity } = await this.#resolveSourceIdentity(
      root,
      relativePath,
      expectedId
    );
    const analyzed = (
      await this.analyze([absolutePath], {
        domain: this.#domain(root) === "series" ? "episode" : "movie",
        repairReason: "Restore/Rebuild candidate from a registered video library root.",
      })
    )[0];
    if (!analyzed || analyzed.status !== "matched" || !analyzed.match)
      throw new Error(
        "The selected file does not have strong enough Media Truth evidence to bind safely"
      );
    return {
      root,
      absolutePath,
      relativePath,
      identity,
      analyzed,
      id: expectedId,
    };
  }

  async #revalidateSourceIdentity(live: LiveCandidate, expectedId: string): Promise<StatIdentity> {
    const current = await this.#resolveSourceIdentity(live.root, live.relativePath, expectedId);
    if (current.absolutePath !== live.absolutePath)
      throw new Error("Recovery source path changed; rescan the root");
    if (
      current.identity.deviceId !== live.identity.deviceId ||
      current.identity.inode !== live.identity.inode ||
      current.identity.sizeBytes !== live.identity.sizeBytes ||
      current.identity.mtime !== live.identity.mtime
    )
      throw new Error("Recovery source identity changed after verification; rescan the root");
    return current.identity;
  }

  async #resolveSourceIdentity(
    root: RegisteredRoot,
    relativePath: string,
    expectedId: string
  ): Promise<{ absolutePath: string; identity: StatIdentity }> {
    const requested = path.join(root.path, relativePath);
    const contained = await containPath(requested, [root]);
    if (
      contained.root.id !== root.id ||
      contained.relativePath.split(path.sep).join("/") !== relativePath
    )
      throw new Error("Recovery path changed; rescan the root");
    if (!VIDEO_EXTENSIONS.includes(path.extname(contained.realPath).toLowerCase()))
      throw new Error("The selected recovery file is not a supported video container");
    const [object, identity] = await Promise.all([
      lstatSourceIdentity(contained.realPath),
      statIdentity(contained.realPath),
    ]);
    if (
      object.type !== "file" ||
      object.deviceId !== identity.deviceId ||
      object.inode !== identity.inode ||
      object.sizeBytes !== identity.sizeBytes
    )
      throw new Error("Recovery source changed; rescan the root");
    if (candidateId(root.id, relativePath, identity) !== expectedId)
      throw new Error("Recovery source evidence changed; rescan the root");
    return { absolutePath: contained.realPath, identity };
  }

  #assertTargetsMatch(source: LiveCandidate, targets: TargetState[]): void {
    const match = source.analyzed.match;
    if (!match) throw new Error("Recovery evidence no longer matches a media target");
    if (targets.length === 0) throw new Error("Choose at least one existing representation");
    for (const target of targets) assertSlotCompatible(match.fields, target.slotKey);

    if (targets[0]!.domain === "movie") {
      if (targets.length !== 1)
        throw new Error("Movie recovery requires exactly one target representation");
      const target = targets[0] as MovieTargetState;
      if (match.domain !== "movie")
        throw new Error("A movie recovery file must target a movie representation");
      if (!titlesCompatible(match.title, target.title))
        throw new Error("Candidate title does not match the selected movie");
      const candidateYear = typeof match.fields.year === "number" ? match.fields.year : null;
      if (candidateYear != null && target.year != null && Math.abs(candidateYear - target.year) > 1)
        throw new Error("Candidate year does not match the selected movie");
      const candidateEdition =
        typeof match.fields.edition === "string" && match.fields.edition.trim()
          ? match.fields.edition.trim()
          : null;
      if (candidateEdition || target.editionName) {
        if (
          !candidateEdition ||
          !target.editionName ||
          !labelsEquivalent(candidateEdition, target.editionName)
        )
          throw new Error("Candidate edition does not match the selected movie edition");
      }
      return;
    }

    if (match.domain !== "episode")
      throw new Error("A series recovery file must target an episode representation");
    const episodeTargets = targets as EpisodeTargetState[];
    if (new Set(episodeTargets.map((target) => target.seriesIdentityId)).size !== 1)
      throw new Error("Every selected episode representation must belong to the same series");
    if (episodeTargets.some((target) => !titlesCompatible(match.title, target.title)))
      throw new Error("Candidate series title does not match every selected episode");
    const season = typeof match.fields.season === "number" ? match.fields.season : null;
    const episodes = Array.isArray(match.fields.episodes)
      ? match.fields.episodes.filter(
          (value): value is number =>
            typeof value === "number" && Number.isInteger(value) && value > 0
        )
      : [];
    const expectedEpisodes = new Set(episodes);
    const selectedEpisodes = new Set(episodeTargets.map((target) => target.episode));
    if (
      episodes.length === 0 ||
      expectedEpisodes.size !== episodes.length ||
      episodeTargets.length !== expectedEpisodes.size ||
      selectedEpisodes.size !== expectedEpisodes.size ||
      [...expectedEpisodes].some((episode) => !selectedEpisodes.has(episode))
    )
      throw new Error("Select the exact episode set proven by the recovery candidate");
    if (episodeTargets.some((target) => target.season !== season))
      throw new Error("Every selected episode representation must belong to the proven season");
  }

  async #targets(
    domain: VideoRecoveryDomain,
    ids: string[],
    db: Db = this.db
  ): Promise<TargetState[] | null> {
    const targets = await Promise.all(ids.map((id) => this.#target(domain, id, db)));
    return targets.some((target) => target == null) ? null : (targets as TargetState[]);
  }

  async #target(
    domain: VideoRecoveryDomain,
    id: string,
    db: Db = this.db
  ): Promise<TargetState | null> {
    if (domain === "movie") {
      const row = await db
        .selectFrom("movie_representations as rep")
        .innerJoin("movie_editions as edition", "edition.id", "rep.edition_id")
        .innerJoin("movies as movie", "movie.identity_id", "edition.movie_identity_id")
        .select([
          "rep.id as id",
          "rep.slot_key as slotKey",
          "rep.updated_at as updatedAt",
          "edition.id as editionId",
          "edition.name as editionName",
          "movie.title as title",
          "movie.year as year",
        ])
        .where("rep.id", "=", id)
        .executeTakeFirst();
      return row ? { domain, ...row } : null;
    }
    const row = await db
      .selectFrom("episode_representations as rep")
      .innerJoin("episodes as episode", "episode.identity_id", "rep.episode_identity_id")
      .innerJoin("series as series", "series.identity_id", "episode.series_identity_id")
      .select([
        "rep.id as id",
        "rep.slot_key as slotKey",
        "rep.updated_at as updatedAt",
        "episode.series_identity_id as seriesIdentityId",
        "episode.identity_id as episodeIdentityId",
        "episode.season_number as season",
        "episode.episode_number as episode",
        "series.title as title",
      ])
      .where("rep.id", "=", id)
      .executeTakeFirst();
    return row ? { domain, ...row } : null;
  }

  async #filledRepresentationIds(
    domain: VideoRecoveryDomain,
    representationIds: string[],
    db: Db = this.db
  ): Promise<Set<string>> {
    if (representationIds.length === 0) return new Set();
    const rows =
      domain === "movie"
        ? await db
            .selectFrom("movie_representation_files as mapping")
            .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
            .select("mapping.representation_id")
            .where("mapping.representation_id", "in", representationIds)
            .where("asset.missing_since", "is", null)
            .execute()
        : await db
            .selectFrom("episode_representation_files as mapping")
            .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
            .select("mapping.representation_id")
            .where("mapping.representation_id", "in", representationIds)
            .where("asset.missing_since", "is", null)
            .execute();
    return new Set(rows.map((row) => row.representation_id));
  }

  async #assetAttachedToTargets(
    db: Db,
    targets: TargetState[],
    fileAssetId: string
  ): Promise<boolean> {
    const targetIds = targets.map((target) => target.id);
    const [movieRepresentations, episodeRepresentations] = await Promise.all([
      db
        .selectFrom("movie_representation_files")
        .select("representation_id")
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      db
        .selectFrom("episode_representation_files")
        .select("representation_id")
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
    ]);
    if (targets[0]!.domain === "movie") {
      if (
        episodeRepresentations.length > 0 ||
        !sameStringSet(
          movieRepresentations.map((row) => row.representation_id),
          targetIds
        )
      )
        return false;
      const editions = await db
        .selectFrom("movie_edition_files")
        .select("edition_id")
        .where("file_asset_id", "=", fileAssetId)
        .execute();
      return sameStringSet(
        editions.map((row) => row.edition_id),
        targets.map((target) => (target as MovieTargetState).editionId)
      );
    }
    if (
      movieRepresentations.length > 0 ||
      !sameStringSet(
        episodeRepresentations.map((row) => row.representation_id),
        targetIds
      )
    )
      return false;
    const episodes = await db
      .selectFrom("episode_file_mappings")
      .select("episode_identity_id")
      .where("file_asset_id", "=", fileAssetId)
      .execute();
    return sameStringSet(
      episodes.map((row) => row.episode_identity_id),
      targets.map((target) => (target as EpisodeTargetState).episodeIdentityId)
    );
  }
}

function normalizeTargetIds(input: { targetId?: string; targetIds?: string[] }): string[] {
  if (input.targetId && input.targetIds)
    throw new Error("Choose either one legacy target or one explicit target set");
  const ids = input.targetIds ? [...input.targetIds] : input.targetId ? [input.targetId] : [];
  if (ids.length === 0) throw new Error("Choose at least one existing representation");
  if (ids.length > 20) throw new Error("Choose no more than 20 target representations");
  if (new Set(ids).size !== ids.length) throw new Error("Target representations must be unique");
  return ids;
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const actual = new Set(left);
  const expected = new Set(right);
  return (
    actual.size === left.length &&
    expected.size === right.length &&
    [...actual].every((value) => expected.has(value))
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

function toPublicCandidate(
  root: RegisteredRoot,
  domain: VideoRecoveryDomain,
  relativePath: string,
  identity: StatIdentity,
  analyzed: ImportCandidate | undefined
): VideoRecoveryCandidate {
  return {
    id: candidateId(root.id, relativePath, identity),
    rootId: root.id,
    domain,
    relativePath,
    sizeBytes: identity.sizeBytes,
    mtime: identity.mtime,
    status: analyzed?.status === "matched" ? "available" : "review",
    title: analyzed?.match?.title ?? null,
    confidence: analyzed?.confidence ?? 0,
    reason: analyzed?.reason ?? "Media analysis is unavailable; review required.",
    evidence: analyzed?.match?.evidence ?? [],
    fields: analyzed?.match?.fields ?? {},
  };
}

function titlesCompatible(left: string, right: string): boolean {
  const a = normalizedLabel(left);
  const b = normalizedLabel(right);
  return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
}

function labelsEquivalent(left: string, right: string): boolean {
  return normalizedLabel(left) === normalizedLabel(right);
}

function normalizedLabel(value: string): string {
  return value
    .toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function assertSlotCompatible(fields: Record<string, unknown>, slotKey: string): void {
  const resolution = candidateResolution(fields);
  const slot = slotKey.toLocaleLowerCase("en-US");
  if (/2160|4k|uhd/.test(slot)) {
    if (resolution !== 2160)
      throw new Error("Candidate quality does not match the selected UHD slot");
    return;
  }
  if (/1080/.test(slot)) {
    if (resolution !== 1080)
      throw new Error("Candidate quality does not match the selected 1080p slot");
    return;
  }
  if (/720/.test(slot)) {
    if (resolution !== 720)
      throw new Error("Candidate quality does not match the selected 720p slot");
    return;
  }
  if (/480|576|\bsd\b/.test(slot)) {
    if (resolution !== 480 && resolution !== 576)
      throw new Error("Candidate quality does not match the selected SD slot");
  }
}

function candidateResolution(fields: Record<string, unknown>): number | null {
  const quality = fields.quality;
  if (quality && typeof quality === "object" && !Array.isArray(quality)) {
    const resolution = (quality as { resolution?: unknown }).resolution;
    if (typeof resolution === "number" && Number.isFinite(resolution)) return resolution;
  }
  const representation = fields.representation;
  if (typeof representation === "string") {
    const match = /(2160|1080|720|576|480)p?/i.exec(representation);
    if (match) return Number(match[1]);
  }
  return null;
}

function importQuality(candidate: ImportCandidate): string | null {
  const fields = candidate.match?.fields;
  if (!fields) return null;
  const quality = fields.quality;
  if (quality && typeof quality === "object" && !Array.isArray(quality)) {
    const source = (quality as { source?: unknown }).source;
    const resolution = (quality as { resolution?: unknown }).resolution;
    if (typeof source === "string" && typeof resolution === "number")
      return `${source}-${resolution}p`;
  }
  return typeof fields.representation === "string" ? fields.representation : null;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}
