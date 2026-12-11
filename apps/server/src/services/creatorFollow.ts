import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  creatorFollowCommitSchema,
  creatorFollowItemSchema,
  creatorFollowPolicySchema,
  creatorFollowSelectionSchema,
  creatorFollowKind,
  CREATOR_FOLLOW_PROVIDER,
  creatorFollowOptionsQuerySchema,
  creatorFollowOptionsViewSchema,
  creatorFollowSearchInputSchema,
  creatorFollowSearchViewSchema,
  creatorFollowListQuerySchema,
  creatorFollowListViewSchema,
  type CreatorFollowSelection,
  type CreatorFollowPolicy,
} from "@mediarr/contracts/requests/creator-follow";
import { nowIso, sql, lockBookIsbnWrite, isPostgresDb, type Db } from "@mediarr/database";
import {
  AcquisitionExclusionRepository,
  BookRepository,
  IdentityRepository,
  MetadataRepository,
  SeriesRepository,
  withRepresentationWrite,
} from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { MonitorEngine, type MonitorEngineCallbacks } from "@mediarr/monitoring";
import type { JobEngine } from "@mediarr/jobs";
import {
  CreatorFollowProvider,
  creatorLocator,
  type CreatorCataloguePorts,
} from "./creatorFollowProvider.js";
import { validateReviewedRepresentationSelection } from "./representationSelection.js";
import { readAddDefaults } from "./addDefaults.js";
import { loadDefaultPolicy, loadPolicyById, validateBookProfileAssignment } from "./policy.js";
import { addMovieInTransaction } from "./movieAdd.js";
import { lockCollectionAliasWrites } from "./collectionCatalogueCreate.js";
import { lockCustomFormats } from "@mediarr/release-engine";

type MonitorInput = Parameters<NonNullable<MonitorEngineCallbacks["onAcquire"]>>[0];
const canonical = (value: unknown): string =>
  value && typeof value === "object"
    ? Array.isArray(value)
      ? `[${value.map(canonical).join(",")}]`
      : `{${Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
          .join(",")}}`
    : (JSON.stringify(value) ?? "null");
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}
export interface CreatorFollowOptions extends CreatorCataloguePorts {
  authorize: (trx: Db) => Promise<boolean>;
  engine: Pick<JobEngine, "enqueueInTransaction">;
  bookLibraryRoot: () => string | null;
}
/** Future titles only. Existing canonical items and their monitoring are always preserved. */
export class CreatorFollowService {
  readonly provider: CreatorFollowProvider;
  private readonly reviewKey = randomBytes(32);
  constructor(
    private readonly db: Db,
    private readonly options: CreatorFollowOptions
  ) {
    this.provider = new CreatorFollowProvider(options);
  }
  private async actor(db: Db, id: string) {
    const query = db.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", id);
    const row = await (
      db.isTransaction && isPostgresDb(db) ? query.forUpdate() : query
    ).executeTakeFirst();
    if (!row || row.role !== "admin" || row.disabled_at)
      throw new AppError(ErrorCode.FORBIDDEN, "Current administrator access is required", 403);
  }
  private async lock(db: Db) {
    if (isPostgresDb(db))
      await sql`lock table app_settings in share row exclusive mode nowait`.execute(db);
    await db
      .insertInto("app_settings")
      .values({ key: "creator.follow.write-lock", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    await db
      .updateTable("app_settings")
      .set({ value: sql.ref("value") })
      .where("key", "=", "creator.follow.write-lock")
      .execute();
  }
  private transaction<T>(book: boolean, edit: (trx: Db) => Promise<T>) {
    return this.db.transaction().execute(async (trx) => {
      if (book) await lockBookIsbnWrite(trx);
      return withRepresentationWrite(trx, edit);
    });
  }
  private mappingKey(actorId: string, selection: CreatorFollowSelection) {
    return `creator.follow.source:${actorId}:${digest(selection.identity)}`;
  }
  private async current(db: Db, actorId: string, selection: CreatorFollowSelection) {
    const mapping = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", this.mappingKey(actorId, selection))
      .executeTakeFirst();
    if (!mapping) return null;
    const source = await db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", mapping.value)
      .executeTakeFirst();
    if (!source || source.policy.length > 32768) conflict("Saved follow source needs review");
    const policy = creatorFollowPolicySchema.parse(JSON.parse(source.policy));
    if (
      policy.actorUserId !== actorId ||
      digest(policy.selection.identity) !== digest(selection.identity) ||
      source.kind !== creatorFollowKind(selection.identity.domain) ||
      source.provider !== CREATOR_FOLLOW_PROVIDER ||
      source.locator !== creatorLocator(selection.identity)
    )
      conflict("Saved follow source identity changed");
    return { source, policy };
  }
  /** One bounded native configuration read, reused for preview, commit and final materialization. */
  private async configuration(db: Db, input: CreatorFollowSelection) {
    if (db.isTransaction) await lockCustomFormats(db);
    let selection = input;
    const profiles: { id: string; name: string }[] = [],
      roots: { id: string; label: string }[] = [],
      evidence: unknown[] = [];
    let author: { id: string; name: string; monitored: boolean } | null = null;
    if (selection.identity.provider === "openlibrary") {
      const row = await db
        .selectFrom("authors")
        .innerJoin("media_identities", "media_identities.id", "authors.identity_id")
        .select([
          "authors.identity_id",
          "authors.name",
          "authors.sort_name",
          "authors.monitored",
          "media_identities.kind",
        ])
        .where("authors.identity_id", "=", selection.identity.authorIdentityId)
        .executeTakeFirst();
      if (!row || row.kind !== "author" || ![0, 1].includes(row.monitored))
        conflict("Choose a current canonical author");
      author = { id: row.identity_id, name: row.name, monitored: row.monitored === 1 };
      evidence.push(row);
      const aliases = await db
        .selectFrom("external_aliases")
        .selectAll()
        .where("provider", "=", "openlibrary")
        .where("namespace", "=", "author")
        .where((eb) =>
          eb.or([
            eb("identity_id", "=", row.identity_id),
            eb("value", "=", selection.identity.personId),
          ])
        )
        .limit(3)
        .execute();
      if (
        aliases.length > 1 ||
        aliases.some(
          (alias) =>
            alias.identity_id !== row.identity_id || alias.value !== selection.identity.personId
        )
      )
        conflict("Author provider identity is ambiguous");
      const open = await db
        .selectFrom("identity_conflicts")
        .select("id")
        .where("provider", "=", "openlibrary")
        .where("namespace", "=", "author")
        .where("value", "=", selection.identity.personId)
        .where("status", "=", "open")
        .executeTakeFirst();
      if (open) conflict("Author provider identity requires review");
      // Exclude alias timestamps: refreshing verified provider evidence isn't a new profile choice.
      evidence.push(
        aliases.map((alias) => [alias.identity_id, alias.provider, alias.namespace, alias.value])
      );
      const root = this.options.bookLibraryRoot();
      if (!root || root.length > 4096) conflict("The native book library root is unavailable");
      roots.push({ id: "native-book-library", label: "Book library" });
      evidence.push({ bookLibraryRoot: root });
      for (const format of selection.formats!) {
        await validateBookProfileAssignment(db, format.qualityProfileId);
        const policy = await loadPolicyById(db, format.qualityProfileId);
        const profile = await db
          .selectFrom("quality_profiles")
          .select(["id", "name"])
          .where("id", "=", format.qualityProfileId)
          .executeTakeFirstOrThrow();
        profiles.push(profile);
        evidence.push(policy);
      }
    } else {
      const defaults = await readAddDefaults(db, selection.identity.domain);
      const selectedId = selection.representationProfileId ?? defaults.setupId ?? null;
      const profile = await validateReviewedRepresentationSelection(db, selection.identity.domain, {
        representationProfileId: selectedId,
      });
      if (!profile || profile.slots.length > 32 || !profile.slots.some((slot) => slot.required))
        conflict("Review an explicit native setup with a required slot");
      selection = { ...selection, representationProfileId: profile.id };
      profiles.push({ id: profile.id, name: profile.name });
      evidence.push(profile, defaults);
      for (const slot of profile.slots.filter((slot) => slot.required)) {
        if (!slot.rootFolderId) conflict("Choose an explicit root for each required slot");
        const rootQuery = db
          .selectFrom("root_folders")
          .selectAll()
          .where("id", "=", slot.rootFolderId);
        const root = await (
          db.isTransaction && isPostgresDb(db) ? rootQuery.forUpdate() : rootQuery
        ).executeTakeFirst();
        if (!root || root.domain !== selection.identity.domain)
          conflict("A required slot root changed");
        roots.push({ id: root.id, label: root.label });
        evidence.push(root);
        evidence.push(
          slot.qualityProfileId
            ? await loadPolicyById(db, slot.qualityProfileId)
            : await loadDefaultPolicy(db)
        );
      }
    }
    const serialized = canonical(evidence);
    if (Buffer.byteLength(serialized) > 1024 * 1024)
      conflict("Creator follow configuration exceeds its review budget");
    return {
      selection,
      profiles: [...new Map(profiles.map((row) => [row.id, row])).values()],
      roots: [...new Map(roots.map((row) => [row.id, row])).values()],
      author,
      configurationDigest: digest(evidence),
    };
  }
  async optionsView(input: unknown, actorId: string) {
    const query = creatorFollowOptionsQuerySchema.parse(input);
    await this.actor(this.db, actorId);
    const table = query.domain === "book" ? "quality_profiles" : "representation_profiles";
    let read = this.db.selectFrom(table).select(["id", "name"]).orderBy("id").limit(26);
    if (query.domain !== "book") read = read.where(sql<boolean>`domain=${query.domain}`);
    if (query.after) read = read.where("id", ">", query.after);
    const rows = await read.execute(),
      profiles = rows.slice(0, 25);
    let defaultProfileId: string | null = null;
    if (query.domain === "book")
      defaultProfileId =
        (
          await this.db
            .selectFrom("quality_profiles")
            .select("id")
            .orderBy("created_at")
            .executeTakeFirst()
        )?.id ?? null;
    else
      defaultProfileId =
        (await readAddDefaults(this.db, query.domain)).setupId ??
        (
          await this.db
            .selectFrom("representation_profiles")
            .select("id")
            .where("domain", "=", query.domain)
            .where("is_default", "=", 1)
            .executeTakeFirst()
        )?.id ??
        null;
    await this.actor(this.db, actorId);
    return creatorFollowOptionsViewSchema.parse({
      domain: query.domain,
      profileKind: query.domain === "book" ? "quality" : "representation",
      profiles,
      defaultProfileId,
      nextCursor: rows.length > 25 ? profiles.at(-1)!.id : null,
      complete: rows.length <= 25,
      formats: query.domain === "book" ? ["epub", "pdf", "azw3", "mobi"] : [],
      defaultFormats: query.domain === "book" ? ["epub"] : [],
      roots:
        query.domain === "book" && this.options.bookLibraryRoot()
          ? [{ id: "native-book-library", label: "Book library" }]
          : [],
      source: "native-configuration",
    });
  }
  async search(input: unknown, actorId: string, signal?: AbortSignal) {
    const query = creatorFollowSearchInputSchema.parse(input);
    await this.actor(this.db, actorId);
    const found = await this.options.schedule(
      query.provider,
      "foreground",
      () =>
        query.provider === "tmdb"
          ? this.options.tmdb.searchCreators(query.q, signal)
          : this.options.openlibrary.searchCreators(query.q, signal),
      signal
    );
    signal?.throwIfAborted();
    await this.actor(this.db, actorId);
    return creatorFollowSearchViewSchema.parse({ ...query, ...found });
  }
  private sign(value: unknown) {
    return createHmac("sha256", this.reviewKey).update(canonical(value)).digest("hex");
  }
  async preview(input: unknown, actorId: string, signal?: AbortSignal) {
    const parsed = creatorFollowSelectionSchema.parse(input);
    await this.actor(this.db, actorId);
    const configuration = await this.configuration(this.db, parsed),
      identity = configuration.selection.identity;
    const person =
      identity.provider === "tmdb"
        ? await this.options.schedule(
            "tmdb",
            "foreground",
            () => this.options.tmdb.creatorPerson(identity.personId, signal),
            signal
          )
        : await this.options.schedule(
            "openlibrary",
            "foreground",
            () => this.options.openlibrary.creatorAuthor(identity.personId, signal),
            signal
          );
    if (identity.provider === "tmdb" && person.adult !== false)
      conflict("Private or unclassified performer identities cannot be followed automatically");
    signal?.throwIfAborted();
    await this.actor(this.db, actorId);
    const fresh = await this.configuration(this.db, configuration.selection);
    if (configuration.configurationDigest !== fresh.configurationDigest)
      conflict("Native follow defaults changed during review");
    const current = await this.current(this.db, actorId, fresh.selection),
      expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    const expectedRevision = digest({
      selection: fresh.selection,
      configurationDigest: fresh.configurationDigest,
      source: current
        ? { id: current.source.id, policy: current.policy, paused: current.source.paused }
        : null,
      name: person.name,
    });
    const reviewToken = this.sign({
      actorId,
      selection: fresh.selection,
      configurationDigest: fresh.configurationDigest,
      expectedRevision,
      expiresAt,
      name: person.name,
    });
    for (const [key, ticket] of this.tickets)
      if (Date.parse(ticket.expiresAt) <= Date.now()) this.tickets.delete(key);
    while (this.tickets.size >= 100) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(reviewToken, { actorId, name: person.name, expiresAt });
    return {
      selection: fresh.selection,
      name: person.name,
      profiles: fresh.profiles,
      roots: fresh.roots,
      author: fresh.author,
      heldReason:
        fresh.author && !fresh.author.monitored ? ("author-monitoring-off" as const) : null,
      sourceId: current?.source.id ?? null,
      enabled: current ? current.source.paused === 0 : false,
      expectedRevision,
      expiresAt,
      reviewToken,
      limitations: [
        "new-announcements-only",
        "existing-monitoring-preserved",
        "unknown-announcements-held",
        "no-private-domain-activation",
        "native-availability-and-acquisition-gates",
      ] as const,
    };
  }
  async save(input: unknown, actorId: string, requestAuthorize?: (trx: Db) => Promise<void>) {
    const body = creatorFollowCommitSchema.parse(input);
    if (
      Date.parse(body.expiresAt) <= Date.now() ||
      Date.parse(body.expiresAt) > Date.now() + 15 * 60_000
    )
      conflict("Follow review expired; preview again");
    return this.transaction(body.selection.identity.domain === "book", async (trx) => {
      await this.lock(trx);
      await requestAuthorize?.(trx);
      await this.actor(trx, actorId);
      if (!(await this.options.authorize(trx)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          "Follow configuration changes are disabled",
          503
        );
      const configuration = await this.configuration(trx, body.selection),
        current = await this.current(trx, actorId, configuration.selection);
      // Name is server-owned review evidence, retained by a bounded short-lived ticket.
      const candidates = this.tickets.get(body.reviewToken);
      if (!candidates || candidates.expiresAt !== body.expiresAt || candidates.actorId !== actorId)
        conflict("Follow review is unavailable; preview again");
      const expected = this.sign({
        actorId,
        selection: configuration.selection,
        configurationDigest: configuration.configurationDigest,
        expectedRevision: body.expectedRevision,
        expiresAt: body.expiresAt,
        name: candidates.name,
      });
      if (!timingSafeEqual(Buffer.from(body.reviewToken, "hex"), Buffer.from(expected, "hex")))
        conflict("Follow defaults changed; preview again");
      const revision = digest({
        selection: configuration.selection,
        configurationDigest: configuration.configurationDigest,
        source: current
          ? { id: current.source.id, policy: current.policy, paused: current.source.paused }
          : null,
        name: candidates.name,
      });
      if (revision !== body.expectedRevision) conflict("Follow source changed; preview again");
      if (body.enabled && configuration.author) {
        if (!configuration.author.monitored)
          conflict(
            "Enable the author through the existing native monitoring review before following future works"
          );
        await lockCollectionAliasWrites(trx);
        if (
          (await this.configuration(trx, configuration.selection)).configurationDigest !==
          configuration.configurationDigest
        )
          conflict("Author binding changed during review");
        const identity = configuration.selection.identity;
        if (identity.provider !== "openlibrary") conflict("Author identity changed");
        const binding = await new IdentityRepository(trx).setExternalAlias(
          identity.authorIdentityId,
          { provider: "openlibrary", namespace: "author", value: identity.personId, confidence: 1 }
        );
        if (binding.conflictId) conflict("Author provider identity changed");
      }
      const committed = await this.configuration(trx, configuration.selection);
      const policy: CreatorFollowPolicy = {
        version: 1,
        selection: committed.selection,
        actorUserId: actorId,
        name: candidates.name,
        configurationDigest: committed.configurationDigest,
        followedAt: current?.policy.followedAt ?? nowIso(),
      };
      let sourceId = current?.source.id;
      if (sourceId)
        await trx
          .updateTable("monitorable_sources")
          .set({
            policy: JSON.stringify(policy),
            paused: body.enabled ? 0 : 1,
            mode: body.enabled ? "auto_future" : "paused",
            updated_at: nowIso(),
          })
          .where("id", "=", sourceId)
          .execute();
      else {
        sourceId = await new MonitorEngine(trx).createSource({
          kind: creatorFollowKind(policy.selection.identity.domain),
          provider: CREATOR_FOLLOW_PROVIDER,
          locator: creatorLocator(policy.selection.identity),
          label: policy.name,
          identityRef:
            policy.selection.identity.provider === "openlibrary"
              ? policy.selection.identity.authorIdentityId
              : null,
          mode: body.enabled ? "auto_future" : "paused",
          policy: policy as unknown as Record<string, unknown>,
          pollIntervalSeconds: 21600,
        });
        await trx
          .insertInto("app_settings")
          .values({
            key: this.mappingKey(actorId, policy.selection),
            value: sourceId,
            updated_at: nowIso(),
          })
          .execute();
      }
      await this.actor(trx, actorId);
      if (!(await this.options.authorize(trx)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          "Follow configuration changes are disabled",
          503
        );
      await requestAuthorize?.(trx);
      return {
        sourceId,
        enabled: body.enabled,
        monitoringScope: "future-announcements" as const,
        existingTitlesChanged: false as const,
      };
    });
  }
  private readonly tickets = new Map<
    string,
    { actorId: string; name: string; expiresAt: string }
  >();
  async list(actorId: string, input: unknown = {}) {
    const query = creatorFollowListQuerySchema.parse(input);
    await this.actor(this.db, actorId);
    const prefix = `creator.follow.source:${actorId}:`;
    let mappings = this.db
      .selectFrom("app_settings")
      .select(["key", "value"])
      .where("key", "like", `${prefix}%`)
      .orderBy("key")
      .limit(26);
    if (query.after) mappings = mappings.where("key", ">", `${prefix}${query.after}`);
    const rows = await mappings.execute(),
      page = rows.slice(0, 25),
      sourceIds = page.map((row) => row.value);
    const sources = sourceIds.length
      ? await this.db
          .selectFrom("monitorable_sources")
          .selectAll()
          .where("id", "in", sourceIds)
          .execute()
      : [];
    const follows = page.flatMap((mapping) => {
      try {
        const source = sources.find((row) => row.id === mapping.value);
        if (!source || source.provider !== CREATOR_FOLLOW_PROVIDER) return [];
        const policy = creatorFollowPolicySchema.parse(JSON.parse(source.policy));
        if (policy.actorUserId !== actorId) return [];
        return [
          {
            sourceId: source.id,
            identity: policy.selection.identity,
            name: policy.name,
            enabled: source.paused === 0 && source.mode !== "paused",
            lastCheckAt: source.last_check_at,
            lastSuccessAt: source.last_success_at,
            health: source.last_error
              ? "needs-review"
              : source.last_success_at
                ? "ok"
                : "never-checked",
          },
        ];
      } catch {
        return [];
      }
    });
    await this.actor(this.db, actorId);
    return creatorFollowListViewSchema.parse({
      follows,
      complete: rows.length <= 25,
      nextCursor: rows.length > 25 ? page.at(-1)!.key.slice(prefix.length) : null,
      unavailable: page.length - follows.length,
    });
  }
  async materialize(input: MonitorInput) {
    const witness = creatorFollowItemSchema.parse(input.item.metadata);
    return this.transaction(witness.identity.domain === "book", async (trx) => {
      await this.lock(trx);
      const source = await trx
        .selectFrom("monitorable_sources")
        .selectAll()
        .where("id", "=", input.source.id)
        .executeTakeFirst();
      if (
        !source ||
        source.paused ||
        !["auto_future", "future_only", "future_filtered"].includes(source.mode) ||
        source.provider !== CREATOR_FOLLOW_PROVIDER
      )
        return { acquired: false, reason: "Follow is paused or unavailable" };
      const policy = creatorFollowPolicySchema.parse(JSON.parse(source.policy));
      await this.actor(trx, policy.actorUserId);
      if (!(await this.options.authorize(trx)))
        return { acquired: false, reason: "Native library changes are disabled" };
      if (
        source.kind !== creatorFollowKind(witness.identity.domain) ||
        source.locator !== creatorLocator(witness.identity) ||
        digest(witness.identity) !== digest(policy.selection.identity) ||
        input.item.externalId !==
          `${witness.identity.provider}:${witness.entry.domain}:${witness.entry.providerId}` ||
        witness.entry.domain !== witness.identity.domain
      )
        conflict("Creator role or title evidence changed");
      const entry = witness.entry;
      if (
        !["planned", "future-date", "future-year"].includes(entry.announcement) ||
        (witness.identity.provider === "tmdb" && entry.adult !== false)
      )
        return { acquired: false, reason: "Announcement or public title evidence is unknown" };
      if (
        (entry.announcement === "future-date" &&
          (!entry.date || entry.date < policy.followedAt.slice(0, 10))) ||
        (entry.announcement === "future-year" &&
          (entry.domain !== "book" ||
            entry.year === null ||
            entry.year <= Number(policy.followedAt.slice(0, 4))))
      )
        conflict("Publication evidence does not match this follow");
      const configuration = await this.configuration(trx, policy.selection);
      if (
        configuration.configurationDigest !== policy.configurationDigest ||
        (configuration.author && !configuration.author.monitored)
      )
        return { acquired: false, reason: "Reviewed profile, root or author monitoring changed" };
      await lockCollectionAliasWrites(trx);
      const namespace = entry.domain === "book" ? "work" : entry.domain,
        identities = new IdentityRepository(trx);
      const aliases = await identities.findByExternalAlias(
        witness.identity.provider,
        namespace,
        entry.providerId
      );
      const conflictRow = await trx
        .selectFrom("identity_conflicts")
        .select("id")
        .where("provider", "=", witness.identity.provider)
        .where("namespace", "=", namespace)
        .where("value", "=", entry.providerId)
        .where("status", "=", "open")
        .executeTakeFirst();
      if (aliases.length > 1 || conflictRow) conflict("Provider title identity requires review");
      if (aliases[0]) {
        const identity = await trx
          .selectFrom("media_identities")
          .select("kind")
          .where("id", "=", aliases[0])
          .executeTakeFirst();
        const table =
          entry.domain === "movie" ? "movies" : entry.domain === "series" ? "series" : "works";
        const canonical = await trx
          .selectFrom(table)
          .select("identity_id")
          .where("identity_id", "=", aliases[0])
          .executeTakeFirst();
        if (identity?.kind !== namespace || !canonical)
          conflict("Provider alias does not bind this canonical media kind");
        return {
          acquired: true,
          handedOff: true,
          reason: "Existing canonical title and monitoring retained",
        };
      }
      if (
        await new AcquisitionExclusionRepository(trx).find({
          domain: entry.domain,
          title: entry.title,
        })
      )
        return {
          acquired: false,
          reason: "Current native exclusion or deletion fence blocks this title",
        };
      let id: string;
      if (entry.domain === "movie") {
        const defaults = await readAddDefaults(trx, "movie");
        const added = await addMovieInTransaction(trx, {
          title: entry.title,
          ...(entry.year !== null ? { year: entry.year } : {}),
          tmdbId: entry.providerId,
          monitored: true,
          representationProfileId: configuration.selection.representationProfileId,
          ...(defaults.minimumAvailability
            ? { minimumAvailability: defaults.minimumAvailability }
            : {}),
        });
        id = added.id;
      } else if (entry.domain === "series") {
        const defaults = await readAddDefaults(trx, "series");
        const repo = new SeriesRepository(trx);
        id = await repo.create({
          title: entry.title,
          ...(entry.year !== null ? { year: entry.year } : {}),
          monitored: true,
          representationProfileId: configuration.selection.representationProfileId,
        });
        await trx
          .updateTable("series")
          .set({
            monitor_policy: JSON.stringify({
              seriesType: defaults.seriesType ?? "standard",
              monitorMode: defaults.monitorMode ?? "future",
              monitorSpecials: false,
            }),
          })
          .where("identity_id", "=", id)
          .execute();
      } else {
        if (witness.identity.provider !== "openlibrary") conflict("Book author evidence changed");
        id = await new BookRepository(trx).addWork(witness.identity.authorIdentityId, {
          title: entry.title,
          ...(entry.year !== null ? { firstPublishedYear: entry.year } : {}),
        });
        await new BookMonitoringService(trx).setTargets(
          id,
          configuration.selection.formats!.map((format) => ({
            ...format,
            requirement: "required",
            editionId: null,
            monitored: true,
          })),
          undefined,
          undefined,
          validateBookProfileAssignment
        );
      }
      if (entry.domain !== "movie") {
        const alias = await identities.setExternalAlias(id, {
          provider: witness.identity.provider,
          namespace,
          value: entry.providerId,
          confidence: 1,
        });
        if (alias.conflictId) conflict("Provider title identity changed");
      }
      await new MetadataRepository(trx).setField(
        id,
        "creatorFollowAnnouncement",
        {
          provider: witness.identity.provider,
          personId: witness.identity.personId,
          role: witness.identity.role,
          announcement: entry.announcement,
          date: entry.date,
          year: entry.year,
          observedAt: witness.observedAt,
        },
        { provider: witness.identity.provider, sourceId: entry.providerId }
      );
      if (entry.domain !== "book") {
        const resourceRef = `${entry.domain}:${id}`;
        await this.options.engine.enqueueInTransaction(
          trx,
          "library.enrich",
          { identityId: id, kind: entry.domain, title: entry.title, year: entry.year },
          {
            resourceRef,
            idempotencyKey: `library-enrich:${id}`,
            workload: "enrichment",
            actorUserId: policy.actorUserId,
          }
        );
        if (entry.domain === "series")
          await this.options.engine.enqueueInTransaction(
            trx,
            "series.sync-episodes",
            { seriesId: id, tmdbId: entry.providerId },
            {
              resourceRef,
              idempotencyKey: `series-sync:${id}`,
              workload: "enrichment",
              actorUserId: policy.actorUserId,
            }
          );
      }
      await this.actor(trx, policy.actorUserId);
      if (
        (await this.configuration(trx, policy.selection)).configurationDigest !==
        policy.configurationDigest
      )
        conflict("Reviewed native configuration changed during materialization");
      if (!(await this.options.authorize(trx)))
        throw new AppError(ErrorCode.EFFECT_DENIED, "Native library changes are disabled", 503);
      return {
        acquired: true,
        handedOff: true,
        reason: "New canonical title follows native Wanted and acquisition rules",
      };
    });
  }
}
