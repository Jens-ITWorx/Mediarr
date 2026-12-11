import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { MetadataRepository, MANUAL_PROVIDER } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import type { ProviderArtworkCandidate, ProviderFieldValues } from "@mediarr/metadata";
import type { Runtime } from "./runtime.js";
import { localArtworkFingerprint } from "./local-artwork.js";
import type { RegisteredRoot } from "@mediarr/storage";
import { approvedArtUrl, selectedArtworkUrls } from "../routes/artwork.js";
import {
  artworkDigest,
  artworkSelectionSourceId,
  artworkSelectionUrl,
  approvedAudibleCover,
} from "./artwork-selection-evidence.js";

/** Bounded source witness reused by the explicit, exact-ASIN Audiobook proposal. */
export async function audiobookAudibleArtworkSnapshot(db: Db, editionId: string, roots: RegisteredRoot[]) {
  const rows = await db
    .selectFrom("metadata_fields")
    .selectAll()
    .where("identity_id", "=", editionId)
    .where("field", "in", ["poster", "cover"])
    .where(
      sql<boolean>`length(value) <= 8192 and length(coalesce(source_id,'')) <= 512 and length(source_provider) <= 128 and length(fetched_at) <= 64`
    )
    .orderBy("field")
    .limit(3)
    .execute();
  const count = await db
    .selectFrom("metadata_fields")
    .select(sql<number>`count(*)`.as("n"))
    .where("identity_id", "=", editionId)
    .where("field", "in", ["poster", "cover"])
    .executeTakeFirstOrThrow();
  if (rows.length !== Number(count.n) || rows.length > 2 || rows.some(row => ![0,1].includes(row.locked) || ![0,1].includes(row.stale) || !Number.isFinite(row.confidence)))
    throw new AppError(ErrorCode.CONFLICT, "Current cover evidence needs review", 409);
  const localFingerprint = await localArtworkFingerprint(db, editionId, roots);
  return { revision: artworkDigest({ rows, localFingerprint }), rows, localFingerprint };
}

/** Server-owned candidate only; caller keeps ASIN, actor, edition and physical-source fences. */
export async function saveAudiobookAudibleArtwork(
  db: Db,
  editionId: string,
  asin: string,
  cover: string,
  expectedRevision: string,
  replaceLocked: boolean,
  authorize: (db: Db) => Promise<void>,
  roots: RegisteredRoot[]
) {
  if (!db.isTransaction || !/^[A-Z0-9]{10}$/.test(asin) || approvedAudibleCover(cover) !== cover)
    throw new AppError(ErrorCode.CONFLICT, "Audible cover evidence needs review", 409);
  const current = await audiobookAudibleArtworkSnapshot(db, editionId, roots);
  if (
    current.revision !== expectedRevision ||
    (!replaceLocked && current.rows.some((row) => row.locked === 1))
  )
    throw new AppError(
      ErrorCode.CONFLICT,
      "Current cover changed or is locked. Review again.",
      409
    );
  await authorize(db);
  const candidate = { id: `asin:${asin}`, kind: "poster" as const, url: cover };
  const sourceId = artworkSelectionSourceId("audible", asin, candidate);
  const existing = current.rows.find((row) => row.field === "poster");
  if (existing) {
    const pinned = await db
      .updateTable("metadata_fields")
      .set({ value: sql.ref("value") })
      .where("identity_id", "=", editionId)
      .where("field", "=", "poster")
      .where("value", "=", existing.value)
      .where("source_provider", "=", existing.source_provider)
      .where("fetched_at", "=", existing.fetched_at)
      .where("locked", "=", existing.locked)
      .where("source_id", existing.source_id === null ? "is" : "=", existing.source_id)
      .executeTakeFirst();
    if (Number(pinned.numUpdatedRows) !== 1)
      throw new AppError(ErrorCode.CONFLICT, "Current cover changed", 409);
  } else {
    const now = nowIso();
    const reserved = await db
      .insertInto("metadata_fields")
      .values({
        identity_id: editionId,
        field: "poster",
        value: JSON.stringify(cover),
        source_provider: MANUAL_PROVIDER,
        source_id: sourceId,
        fetched_at: now,
        confidence: 1,
        locked: 1,
        locked_at: now,
        stale: 0,
      })
      .onConflict((c) => c.columns(["identity_id", "field"]).doNothing())
      .returning("identity_id")
      .executeTakeFirst();
    if (!reserved) throw new AppError(ErrorCode.CONFLICT, "Current cover changed", 409);
  }
  await new MetadataRepository(db).setField(editionId, "poster", cover, {
    provider: MANUAL_PROVIDER,
    sourceId,
  });
  const after = await audiobookAudibleArtworkSnapshot(db, editionId, roots),
    selected = after.rows.find((row) => row.field === "poster");
  if (
    !selected ||
    current.localFingerprint !== after.localFingerprint ||
    selected.value !== JSON.stringify(cover) ||
    selected.source_id !== sourceId ||
    selected.locked !== 1 ||
    artworkDigest(current.rows.filter((row) => row.field !== "poster")) !==
      artworkDigest(after.rows.filter((row) => row.field !== "poster"))
  )
    throw new AppError(ErrorCode.CONFLICT, "Current cover changed", 409);
  await authorize(db);
  return artworkSelectionUrl(selected);
}

export type ArtworkDomain = "movie" | "series" | "audiobook" | "book";
/** OM035: audiobook editions and book works both choose covers from OpenLibrary candidates. */
const isBookLike = (domain: ArtworkDomain) => domain === "audiobook" || domain === "book";
const identityKind = (domain: ArtworkDomain) =>
  domain === "audiobook" ? "audiobook-edition" : domain === "book" ? "work" : domain;
export type ArtworkKind = "poster" | "backdrop";
export type ArtworkActor = { id: string; sessionHash: string };
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.artwork_evidence_changed_or_is_a6f2d9cbca"),
    409
  );
const boundedText = (column: string, max: number) =>
  sql<
    string | null
  >`case when length(${sql.ref(column)}) <= ${max} then ${sql.ref(column)} else null end`;
const candidateSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  kind: z.enum(["poster", "backdrop"]),
  url: z.string().max(2048),
  width: z.number().int().positive().max(20000).optional(),
  height: z.number().int().positive().max(20000).optional(),
  language: z.string().max(32).nullable().optional(),
});

function usableUrl(provider: "tmdb" | "openlibrary", value: unknown): string | null {
  const approved = approvedArtUrl(value);
  if (!approved || approved.length > 2048) return null;
  const url = new URL(approved);
  if (url.search || url.hash) return null;
  return provider === "tmdb"
    ? url.hostname === "image.tmdb.org" && url.pathname.startsWith("/t/p/")
      ? approved
      : null
    : url.hostname === "covers.openlibrary.org" && url.pathname.startsWith("/b/id/")
      ? approved
      : null;
}

/** Provider results are discovery evidence, never client-supplied image locations. */
function candidatesFrom(
  result: ProviderFieldValues,
  provider: "tmdb" | "openlibrary",
  kind: ArtworkKind
): ProviderArtworkCandidate[] {
  const found: ProviderArtworkCandidate[] = [];
  const seen = new Set<string>();
  if (Array.isArray(result.artwork)) {
    for (const raw of result.artwork.slice(0, 80)) {
      const parsed = candidateSchema.safeParse(raw);
      if (!parsed.success || parsed.data.kind !== kind || seen.has(parsed.data.id)) continue;
      const url = usableUrl(provider, parsed.data.url);
      if (!url) continue;
      seen.add(parsed.data.id);
      found.push({
        id: parsed.data.id,
        kind: parsed.data.kind,
        url,
        ...(parsed.data.width === undefined ? {} : { width: parsed.data.width }),
        ...(parsed.data.height === undefined ? {} : { height: parsed.data.height }),
        ...(parsed.data.language === undefined ? {} : { language: parsed.data.language }),
      });
      if (found.length === 40) break;
    }
  }
  if (found.length === 0) {
    const primary = result.fields?.[kind] ?? (kind === "poster" ? result.fields?.cover : null);
    const url = usableUrl(provider, primary);
    if (url) found.push({ id: `primary:${artworkDigest(url)}`, kind, url });
  }
  return found;
}

export class ArtworkSelectionService {
  private readonly reviews = new Map<
    string,
    {
      actor: ArtworkActor;
      domain: ArtworkDomain;
      id: string;
      parentId: string | null;
      provider: "tmdb" | "openlibrary";
      aliasValue: string;
      kind: ArtworkKind;
      candidate: ProviderArtworkCandidate;
      sourceRevision: string;
      expires: number;
      reserved: boolean;
    }
  >();
  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime,
    private readonly now = Date.now
  ) {}
  close() {
    this.reviews.clear();
  }

  private async snapshot(
    db: Db,
    domain: ArtworkDomain,
    id: string,
    kind: ArtworkKind,
    lock = false
  ) {
    if (isBookLike(domain) && kind !== "poster")
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.audiobook_artwork_supports_posters_only_44b3ec3758"),
        400
      );
    const pgLock = lock && isPostgresDb(db);
    let identityQuery = db
      .selectFrom("media_identities")
      .selectAll()
      .where("id", "=", id)
      .where(
        sql<boolean>`length(kind) <= 64 and length(created_at) <= 64 and length(updated_at) <= 64`
      );
    if (pgLock) identityQuery = identityQuery.forUpdate().noWait();
    const identity = await identityQuery.executeTakeFirst();
    if (!identity || identity.kind !== identityKind(domain))
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artwork_target_not_found_39ecc0e8db"), 404);
    let entity;
    let parent = null;
    let parentIdentity = null;
    let parentId: string | null = null;
    let title: string;
    if (domain === "audiobook") {
      let query = db.selectFrom("audiobook_editions").selectAll().where("identity_id", "=", id)
        .where(sql<boolean>`length(coalesce(subtitle,'')) <= 1024 and length(coalesce(language,'')) <= 64
          and length(coalesce(publisher,'')) <= 1024 and length(coalesce(publication_date,'')) <= 64
          and length(coalesce(isbn,'')) <= 256 and length(manual_locks) <= 8192
          and length(work_identity_id) = 36 and length(created_at) <= 64 and length(updated_at) <= 64`);
      if (pgLock) query = query.forUpdate().noWait();
      entity = await query.executeTakeFirst();
      if (!entity) throw conflict();
      parentId = entity.work_identity_id;
      let parentIdentityQuery = db
        .selectFrom("media_identities")
        .selectAll()
        .where("id", "=", parentId)
        .where(
          sql<boolean>`length(kind) <= 64 and length(created_at) <= 64 and length(updated_at) <= 64`
        );
      if (pgLock) parentIdentityQuery = parentIdentityQuery.forUpdate().noWait();
      parentIdentity = await parentIdentityQuery.executeTakeFirst();
      if (!parentIdentity || parentIdentity.kind !== "work") throw conflict();
      let workQuery = db
        .selectFrom("works")
        .selectAll()
        .where("identity_id", "=", parentId)
        .where(
          sql<boolean>`length(title) <= 512 and length(coalesce(series_name,'')) <= 1024 and length(author_identity_id) = 36`
        );
      if (pgLock) workQuery = workQuery.forUpdate().noWait();
      parent = await workQuery.executeTakeFirst();
      if (!parent) throw conflict();
      title = parent.title;
    } else if (domain === "book") {
      let query = db
        .selectFrom("works")
        .selectAll()
        .where("identity_id", "=", id)
        .where(sql<boolean>`length(title) <= 512 and length(coalesce(series_name,'')) <= 1024 and length(author_identity_id) = 36`);
      if (pgLock) query = query.forUpdate().noWait();
      entity = await query.executeTakeFirst();
      if (!entity) throw conflict();
      title = entity.title;
    } else {
      let query = db
        .selectFrom(domain === "movie" ? "movies" : "series")
        .selectAll()
        .where("identity_id", "=", id)
        .where(sql<boolean>`length(title) <= 512 and length(sort_title) <= 512 and length(coalesce(monitor_policy,'')) <= 8192
          and length(status) <= 32 and length(coalesce(representation_profile_id,'')) <= 128 and length(added_at) <= 64 and length(updated_at) <= 64`);
      if (pgLock) query = query.forUpdate().noWait();
      entity = await query.executeTakeFirst();
      if (!entity) throw conflict();
      title = entity.title;
    }
    const provider = isBookLike(domain) ? ("openlibrary" as const) : ("tmdb" as const);
    let aliasQuery = db
      .selectFrom("external_aliases")
      .select(["id", "identity_id", "confidence"])
      .select([
        boundedText("provider", 128).as("provider"),
        boundedText("namespace", 128).as("namespace"),
        boundedText("value", 256).as("value"),
        boundedText("created_at", 64).as("created_at"),
        boundedText("verified_at", 64).as("verified_at"),
        sql<number>`case when length(coalesce(verified_at,'')) <= 64 then 1 else 0 end`.as(
          "bounded"
        ),
      ])
      .where("identity_id", "in", parentId ? [id, parentId] : [id])
      .orderBy("id")
      .limit(65);
    if (pgLock) aliasQuery = aliasQuery.forUpdate().noWait();
    const aliases = await aliasQuery.execute();
    if (
      aliases.length > 64 ||
      aliases.some(
        (a) => a.bounded !== 1 || !a.provider || !a.namespace || !a.value || !a.created_at
      )
    )
      throw conflict();
    // OM035: a book work carries its OpenLibrary work id as "work" (added by OLID) and/or "book"
    // (provider enrichment); both must name the same work.
    const aliasNamespaces = domain === "book" ? ["work", "book"] : [domain === "audiobook" ? "book" : domain];
    const sourceAliases = aliases.filter(
      (a) =>
        a.provider === provider &&
        a.identity_id === (parentId ?? id) &&
        aliasNamespaces.includes(a.namespace!)
    );
    if (
      sourceAliases.length === 0 ||
      sourceAliases.length > aliasNamespaces.length ||
      new Set(sourceAliases.map((a) => a.value)).size !== 1 ||
      new Set(sourceAliases.map((a) => a.namespace)).size !== sourceAliases.length
    )
      throw conflict();
    const aliasValue = sourceAliases[0]!.value!;
    if (!(isBookLike(domain) ? /^OL[1-9]\d*W$/ : /^[1-9]\d{0,15}$/).test(aliasValue))
      throw conflict();
    if (
      !isBookLike(domain) &&
      (!Number.isSafeInteger(Number(aliasValue)) || Number(aliasValue) <= 0)
    )
      throw conflict();
    if (
      domain === "audiobook" &&
      aliases.some(
        (a) =>
          a.identity_id === id &&
          (a.namespace === "openlibrary.work" ||
            (a.provider === "openlibrary" && ["book", "work"].includes(a.namespace!))) &&
          a.value !== aliasValue
      )
    )
      throw conflict();
    let holdersQuery = db
      .selectFrom("external_aliases")
      .select(["id", "identity_id"])
      .where("provider", "=", provider)
      .where("namespace", "in", aliasNamespaces)
      .where("value", "=", aliasValue)
      .orderBy("id")
      .limit(3);
    if (pgLock) holdersQuery = holdersQuery.forUpdate().noWait();
    const holders = await holdersQuery.execute();
    if (
      holders.length !== sourceAliases.length ||
      holders.some((holder) => holder.identity_id !== (parentId ?? id))
    )
      throw conflict();
    let rowsQuery = db
      .selectFrom("metadata_fields")
      .select(["identity_id", "field", "locked", "stale", "confidence"])
      .select([
        boundedText("value", 8192).as("value"),
        boundedText("source_provider", 256).as("source_provider"),
        boundedText("source_id", 1024).as("source_id"),
        boundedText("fetched_at", 64).as("fetched_at"),
        boundedText("locked_at", 64).as("locked_at"),
        sql<number>`case when length(coalesce(source_id,'')) <= 1024 and length(coalesce(locked_at,'')) <= 64 then 1 else 0 end`.as(
          "bounded"
        ),
      ])
      .where("identity_id", "=", id)
      .where("field", "in", kind === "poster" ? ["poster", "cover"] : ["backdrop"])
      .orderBy("field")
      .limit(3);
    if (pgLock) rowsQuery = rowsQuery.forUpdate().noWait();
    const rawRows = await rowsQuery.execute();
    const rows = rawRows.map((row) => {
      if (
        row.bounded !== 1 ||
        row.value === null ||
        row.source_provider === null ||
        row.fetched_at === null ||
        ![0, 1].includes(row.locked) ||
        ![0, 1].includes(row.stale) ||
        !Number.isFinite(row.confidence)
      )
        throw conflict();
      return {
        ...row,
        value: row.value,
        source_provider: row.source_provider,
        fetched_at: row.fetched_at,
      };
    });
    const localFingerprint =
      kind === "poster"
        ? await localArtworkFingerprint(db, id, this.runtime.workbench.roots())
        : null;
    const evidence = {
      identity,
      entity,
      parentIdentity,
      parent,
      aliases,
      holders,
      rows,
      localFingerprint,
    };
    return {
      target: { domain, id, parentId, title },
      provider,
      aliasValue,
      kind,
      evidence,
      sourceRevision: artworkDigest({ domain, kind, ...evidence }),
    };
  }

  private async publicState(snapshot: Awaited<ReturnType<ArtworkSelectionService["snapshot"]>>) {
    let currentUrl: string | null = null;
    for (const field of snapshot.kind === "poster" ? ["poster", "cover"] : ["backdrop"]) {
      const row = snapshot.evidence.rows.find((r) => r.field === field);
      if (!row) continue;
      try {
        if (approvedArtUrl(JSON.parse(row.value))) {
          currentUrl = `/api/v1/artwork/${snapshot.kind}/${snapshot.target.id}`;
          break;
        }
      } catch {
        /* unparseable fields are not displayed */
      }
    }
    const selectedRow = snapshot.evidence.rows.find((r) => r.field === snapshot.kind);
    if (selectedRow) {
      try {
        if (approvedArtUrl(JSON.parse(selectedRow.value)))
          currentUrl = artworkSelectionUrl(selectedRow) ?? currentUrl;
      } catch {
        /* invalid stored artwork remains closed */
      }
    }
    if (!currentUrl && snapshot.evidence.localFingerprint)
      currentUrl = `/api/v1/artwork/${snapshot.kind}/${snapshot.target.id}`;
    return {
      target: snapshot.target,
      kind: snapshot.kind,
      sourceRevision: snapshot.sourceRevision,
      current: {
        url: currentUrl,
        locked: snapshot.evidence.rows.some((r) => r.field === snapshot.kind && r.locked === 1),
      },
    };
  }

  async state(domain: ArtworkDomain, id: string, kind: ArtworkKind) {
    return this.publicState(await this.snapshot(this.db, domain, id, kind));
  }

  private async fresh(snapshot: Awaited<ReturnType<ArtworkSelectionService["snapshot"]>>) {
    let result: ProviderFieldValues;
    try {
      result = await this.runtime.metadata.fetchProvider(
        snapshot.provider,
        { domain: snapshot.target.domain, aliasValue: snapshot.aliasValue },
        { priority: "foreground", fresh: true }
      );
    } catch {
      throw conflict();
    }
    const matches = result.aliases?.filter(
      (a) => a.namespace === (snapshot.provider === "tmdb" ? snapshot.target.domain : "book")
    );
    if (
      result.noMatch ||
      !matches ||
      matches.length !== 1 ||
      matches[0]!.value !== snapshot.aliasValue
    )
      throw conflict();
    return candidatesFrom(result, snapshot.provider, snapshot.kind);
  }

  private isSelected(
    snapshot: Awaited<ReturnType<ArtworkSelectionService["snapshot"]>>,
    candidate: ProviderArtworkCandidate
  ): boolean {
    const row = snapshot.evidence.rows.find((r) => r.field === snapshot.kind);
    return (
      !!row &&
      row.locked === 1 &&
      row.source_provider === MANUAL_PROVIDER &&
      row.source_id ===
        artworkSelectionSourceId(snapshot.provider, snapshot.aliasValue, candidate) &&
      row.value === JSON.stringify(candidate.url)
    );
  }

  async candidates(domain: ArtworkDomain, id: string, kind: ArtworkKind, actor: ArtworkActor) {
    const snapshot = await this.snapshot(this.db, domain, id, kind);
    const found = await this.fresh(snapshot);
    if ((await this.snapshot(this.db, domain, id, kind)).sourceRevision !== snapshot.sourceRevision)
      throw conflict();
    for (const [key, review] of this.reviews)
      if (review.expires <= this.now()) this.reviews.delete(key);
    const candidates = found.map((candidate) => {
      while (this.reviews.size >= 1000) {
        const oldest = [...this.reviews].find(([, review]) => !review.reserved);
        if (!oldest) throw conflict();
        this.reviews.delete(oldest[0]);
      }
      const reviewToken = randomUUID();
      this.reviews.set(reviewToken, {
        actor,
        domain,
        id,
        parentId: snapshot.target.parentId,
        provider: snapshot.provider,
        aliasValue: snapshot.aliasValue,
        kind,
        candidate,
        sourceRevision: snapshot.sourceRevision,
        expires: this.now() + 10 * 60 * 1000,
        reserved: false,
      });
      return {
        ...candidate,
        provider: snapshot.provider,
        reviewToken,
        selected: this.isSelected(snapshot, candidate),
      };
    });
    return { ...(await this.publicState(snapshot)), candidates };
  }

  async apply(
    domain: ArtworkDomain,
    id: string,
    actor: ArtworkActor,
    input: {
      reviewToken: string;
      expectedSourceRevision: string;
      replaceLocked?: boolean | undefined;
    },
    authorize: (transaction: Db) => Promise<void>,
    correlationId: string
  ) {
    const review = this.reviews.get(input.reviewToken);
    if (
      !review ||
      review.reserved ||
      review.expires <= this.now() ||
      review.domain !== domain ||
      review.id !== id ||
      review.actor.id !== actor.id ||
      review.actor.sessionHash !== actor.sessionHash ||
      review.sourceRevision !== input.expectedSourceRevision
    )
      throw conflict();
    review.reserved = true;
    try {
      const snapshot = await this.snapshot(this.db, domain, id, review.kind);
      if (
        snapshot.sourceRevision !== review.sourceRevision ||
        snapshot.target.parentId !== review.parentId ||
        this.isSelected(snapshot, review.candidate)
      )
        throw conflict();
      if (
        snapshot.evidence.rows.some((r) => r.field === review.kind && r.locked === 1) &&
        input.replaceLocked !== true
      )
        throw conflict();
      const fresh = await this.fresh(snapshot);
      if (!fresh.some((candidate) => artworkDigest(candidate) === artworkDigest(review.candidate)))
        throw conflict();
      const transaction = this.db.transaction();
      const saved = await (
        isPostgresDb(this.db) ? transaction.setIsolationLevel("read committed") : transaction
      ).execute(async (trx) => {
        await authorize(trx);
        // Row locks cannot fence a new holder on another identity. Keep this alias fence local
        // to the short mutation transaction, after all provider network requests have completed.
        if (isPostgresDb(trx))
          await sql`lock table external_aliases in share mode nowait`.execute(trx);
        const current = await this.snapshot(trx, domain, id, review.kind, true);
        if (current.sourceRevision !== review.sourceRevision || review.expires <= this.now())
          throw conflict();
        const existing = current.evidence.rows.find((r) => r.field === review.kind);
        const sourceId = artworkSelectionSourceId(
          review.provider,
          review.aliasValue,
          review.candidate
        );
        if (existing) {
          const pinned = await trx
            .updateTable("metadata_fields")
            .set({ value: sql.ref("value") })
            .where("identity_id", "=", id)
            .where("field", "=", review.kind)
            .where("value", "=", existing.value)
            .where("fetched_at", "=", existing.fetched_at)
            .where("source_provider", "=", existing.source_provider)
            .where("source_id", existing.source_id === null ? "is" : "=", existing.source_id)
            .where("locked", "=", existing.locked)
            .where("stale", "=", existing.stale)
            .executeTakeFirst();
          if (Number(pinned.numUpdatedRows) !== 1) throw conflict();
        } else {
          // Reserve absence atomically: a normal metadata writer does not share our source locks.
          const now = nowIso();
          const reserved = await trx
            .insertInto("metadata_fields")
            .values({
              identity_id: id,
              field: review.kind,
              value: JSON.stringify(review.candidate.url),
              source_provider: MANUAL_PROVIDER,
              source_id: sourceId,
              fetched_at: now,
              confidence: 1,
              locked: 1,
              locked_at: now,
              stale: 0,
            })
            .onConflict((c) => c.columns(["identity_id", "field"]).doNothing())
            .returning("identity_id")
            .executeTakeFirst();
          if (!reserved) throw conflict();
        }
        await new MetadataRepository(trx).setField(id, review.kind, review.candidate.url, {
          provider: MANUAL_PROVIDER,
          sourceId,
        });
        await authorize(trx);
        const after = await this.snapshot(trx, domain, id, review.kind);
        const selected = after.evidence.rows.find((r) => r.field === review.kind);
        if (!this.isSelected(after, review.candidate) || !selected) throw conflict();
        const unchanged = (s: typeof current) => ({
          ...s.evidence,
          rows: s.evidence.rows.filter((r) => r.field !== review.kind),
        });
        if (artworkDigest(unchanged(current)) !== artworkDigest(unchanged(after))) throw conflict();
        const event = await new EventLog(trx).append("artwork.selection.applied", {
          correlationId,
          resourceRef: `${identityKind(domain) === "work" ? "book" : identityKind(domain)}:${id}`,
          payload: {
            actorId: actor.id,
            domain,
            identityId: id,
            kind: review.kind,
            provider: review.provider,
            selectionId: review.candidate.id,
            previousRevision: review.sourceRevision,
            sourceRevision: after.sourceRevision,
          },
        });
        await authorize(trx);
        if (
          (await this.snapshot(trx, domain, id, review.kind)).sourceRevision !==
          after.sourceRevision
        )
          throw conflict();
        const urls = await selectedArtworkUrls(trx, [id], review.kind);
        const artworkUrl = urls.get(id);
        if (!artworkUrl) throw conflict();
        return {
          event,
          response: {
            target: after.target,
            kind: review.kind,
            sourceRevision: after.sourceRevision,
            artworkUrl,
            locked: true as const,
            selection: { id: review.candidate.id, provider: review.provider },
          },
        };
      });
      await this.runtime.events.publishCommitted(saved.event);
      return saved.response;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "23505"].includes(
          String(error.code)
        )
      )
        throw conflict();
      throw error;
    } finally {
      this.reviews.delete(input.reviewToken);
    }
  }
}
