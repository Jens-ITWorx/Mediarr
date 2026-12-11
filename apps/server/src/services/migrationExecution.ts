import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@mediarr/database";
import { parseRelease } from "@mediarr/release-engine";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { RiskClass } from "./operations.js";
import { resolveFileRepresentationLifecycle } from "./representationLifecycle.js";
import {
  CAPTAIN_LIBRARY,
  CAPTAIN_MOVIE_REF,
  CAPTAIN_SLOT,
  observeCaptainPilotMount,
  verifyCaptainPilotTarget,
} from "./captainPilotStorage.js";
import { AUDIOBOOK_SLOT, canonicalPackRef, packPinFor, resolveMigrationScopeResource, validateMigrationScopeDestinations, type MigrationScope, type MigrationScopeResource } from "./migrationScope.js";
export type MigrationMusicJob = "music.rendition.acquire" | "music.rendition.desired.acquire" | "music.import-continue";
interface Context { scope: MigrationScope; version: number; resource: MigrationScopeResource; kind: "acquire" | "import" | "outbox" | "music"; musicJob?: MigrationMusicJob; outboxKind?: string; publication?: { resource: MigrationScopeResource; path: string; assetId: string }[]; captainMount?: string }
type Store = Context | { kind: "poll" } | undefined;
const deny = (): never => { throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.partial_takeover_requires_a_currently_f499a594b3"), 503); };
const denyBecause = (reason: string): never => { throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.partial_takeover_denied_466c322614", { apiValue0: `${reason}` }), 503); };
const UUID = /^[0-9a-f-]{36}$/i;
/**
 * Music (2026-10-29 owner decision 1): only the reviewed rendition's own acquisition, its desired
 * acquisition and its import continuation run. Album-level Soulseek, dedup, title-copy, retag,
 * rename and release grants have no admitted operation here and stay denied.
 */
const MUSIC_OPS: Record<MigrationMusicJob, { acquire: string[]; mutate: string[] }> = {
  "music.rendition.acquire": {
    acquire: ["enqueue:music.rendition.acquire", "job:music.rendition.acquire", "music.rendition.acquire"],
    mutate: ["music.rendition.acquire", "music.import.fulfill", "import.execute"],
  },
  "music.rendition.desired.acquire": {
    acquire: ["enqueue:music.rendition.desired.acquire", "job:music.rendition.desired.acquire", "music.rendition.desired.acquire"],
    mutate: ["music.rendition.desired.acquire", "music.import.fulfill", "import.execute"],
  },
  // a continuation never contacts slskd or starts another download
  "music.import-continue": {
    acquire: [],
    mutate: ["enqueue:music.import-continue", "job:music.import-continue", "music.import.fulfill", "import.execute"],
  },
};
/** Reviewed v3 unit evidence that must not drift between admission and each later check. */
const pinShape = (resource: MigrationScopeResource) => JSON.stringify([resource.episodeRefs ?? null, resource.seasonNumbers ?? null, resource.trackRefs ?? null, resource.albumId ?? null, resource.editionId ?? null, resource.format ?? null]);
/** Server-owned asynchronous context. Payload domain/root claims never confer authority. */
export class MigrationExecution {
  constructor(private readonly db: Db, private readonly context = new AsyncLocalStorage<Store>(), private readonly captainPilotWrites = false) {}
  /**
   * The same execution context read through another connection. A guard inside a SQLite write
   * transaction must not read through the main connection it is itself holding.
   */
  withDb(db: Db): MigrationExecution { return db === this.db ? this : new MigrationExecution(db, this.context, this.captainPilotWrites); }
  private async state(): Promise<{ mode: string; version: number; scope?: MigrationScope } | null> {
    const row = await this.db.selectFrom("app_settings").select("value").where("key", "=", "migration.takeover.state").executeTakeFirst();
    if (!row) return null;
    try { const state = JSON.parse(row.value); if (!state || !["observe", "shadow", "partial", "full"].includes(state.mode) || !Number.isSafeInteger(state.version) || state.version < 1) return deny(); return state; } catch { return deny(); }
  }
  async partial(): Promise<boolean> { return (await this.state())?.mode === "partial"; }
  private async resolved(resourceRef: string, slot?: string | null, publishing = false): Promise<Omit<Context, "kind">> {
    const state = await this.state();
    if (state?.mode !== "partial" || !state.scope) return deny();
    // an episode a reviewed season pack placed is published under that pack's scope
    const pack = publishing && resourceRef.startsWith("episode:") && !state.scope.selections?.some((selected) => selected.resourceRef === resourceRef) ? packPinFor(state.scope, resourceRef, slot) : null;
    const resource = await resolveMigrationScopeResource(this.db, state.scope, pack?.resourceRef ?? resourceRef, pack?.slotKey ?? slot);
    if (pack && !resource.episodeRefs?.includes(resourceRef)) return deny();
    return { scope: state.scope, version: state.version, resource };
  }
  /**
   * Book/Audiobook (2026-10-29): an edition that already has a copy keeps it; Partial never
   * replaces it. `settledOnly` counts only filled audiobook copies, so an interrupted import of the
   * same grab (still validating) can recover.
   */
  async keepsExistingCopy(resourceRef: string, format?: string | null, settledOnly = false, grab?: { id: string; correlationId: string; importPlanId: string | null }): Promise<boolean> {
    if (!await this.partial()) return false;
    const [kind, id] = resourceRef.split(":");
    // copies this same grab placed (a crash-retry of its own import) are its own work, never "existing"
    const ownPlans = grab ? await this.ownImportPlans(grab) : [];
    if (kind === "book-edition" && id) {
      if (!format) return true;
      const own = ownPlans.length ? (await this.db.selectFrom("book_import_fulfillments").select("file_asset_id").where("plan_id", "in", ownPlans).execute()).map((row) => row.file_asset_id).filter((value): value is string => value !== null) : [];
      const assets = await this.db.selectFrom("edition_format_assets").select(["format", "file_asset_id"]).where("edition_id", "=", id).execute();
      return assets.some((row) => row.format.toLowerCase() === format.toLowerCase() && !own.includes(row.file_asset_id));
    }
    if (kind === "audiobook-edition" && id) {
      const statuses: ("filled" | "validating" | "incomplete")[] = settledOnly ? ["filled"] : ["filled", "validating", "incomplete"];
      const own = ownPlans.length ? (await this.db.selectFrom("audiobook_import_fulfillments").select("representation_id").where("plan_id", "in", ownPlans).execute()).map((row) => row.representation_id).filter((value): value is string => value !== null) : [];
      const copies = await this.db.selectFrom("audiobook_representations").select("id").where("edition_identity_id", "=", id).where("status", "in", statuses).execute();
      return copies.some((copy) => !own.includes(copy.id));
    }
    return false;
  }
  /** Import plans written by this grab: its recorded plan, its correlation, and its Audio intent. */
  private async ownImportPlans(grab: { id: string; correlationId: string; importPlanId: string | null }): Promise<string[]> {
    const plans = await this.db.selectFrom("import_plans").select("id").where("correlation_id", "=", grab.correlationId).execute();
    const intents = await this.db.selectFrom("audiobook_acquisition_intents").select("plan_id").where("grab_id", "=", grab.id).execute();
    return [...new Set([...(grab.importPlanId ? [grab.importPlanId] : []), ...plans.map((row) => row.id), ...intents.map((row) => row.plan_id).filter((value): value is string => typeof value === "string")])];
  }
  async runResource<T>(resourceRef: string, slot: string | null | undefined, action: () => Promise<T>): Promise<T> {
    if (this.captainPilotWrites) return deny();
    if (!await this.partial()) return this.context.run(undefined, action);
    // 2026-10-29 owner decision 3: multi-season packs are adopted/imported only, never searched
    if (resourceRef.startsWith("seasons:")) return denyBecause("multi-season packs are adopted and imported only; no search dispatch");
    if (resourceRef.startsWith("music-rendition:")) return denyBecause("Music renditions acquire only through their reviewed rendition job");
    const context = await this.resolved(resourceRef, slot);
    if (context.resource.domain === "book" || context.resource.domain === "audiobook") {
      if (await this.keepsExistingCopy(resourceRef, context.resource.format ?? null))
        return denyBecause("kept existing: the edition already has this copy and Partial never replaces it");
      if (context.resource.domain === "audiobook") {
        const wishes = await this.db.selectFrom("audiobook_representation_wishes").select("id").where("edition_identity_id", "=", context.resource.editionId!).where("status", "=", "wanted").limit(1).execute();
        if (wishes.length) return denyBecause("audiobook representation wishes are not part of a Partial unit");
      }
    }
    return this.context.run({ ...context, kind: "acquire" }, action);
  }
  private async captainContext(resourceRef: string, slot: string | null | undefined) {
    if (!this.captainPilotWrites || resourceRef !== CAPTAIN_MOVIE_REF || slot !== CAPTAIN_SLOT)
      return deny();
    const context = await this.resolved(resourceRef, slot);
    if (
      context.scope.version !== 2 ||
      context.scope.domain !== "movie" ||
      context.scope.rootFolderIds.length !== 1 ||
      context.scope.roots.length !== 1 ||
      context.scope.selections?.length !== 1 ||
      context.scope.resourcePins?.length !== 1 ||
      context.resource.rootPath !== CAPTAIN_LIBRARY ||
      context.resource.rootRealPath !== CAPTAIN_LIBRARY
    ) return deny();
    const captainMount = await observeCaptainPilotMount();
    if (!captainMount || !await this.captainModeCurrent(context.version)) return deny();
    return { ...context, captainMount };
  }
  private async captainModeCurrent(version: number): Promise<boolean> {
    const flag = await this.db.selectFrom("app_settings").select("value")
      .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
    const state = await this.state();
    return flag?.value === "1" && state?.mode === "partial" && state.version === version;
  }
  async runCaptainPilot<T>(resourceRef: string, slot: string, action: () => Promise<T>): Promise<T> {
    const context = await this.captainContext(resourceRef, slot);
    return this.context.run({ ...context, kind: "acquire" }, action);
  }
  async captainPilotAvailable(resourceRef: string, slot: string): Promise<boolean> {
    try {
      await this.captainContext(resourceRef, slot);
      return true;
    } catch {
      return false;
    }
  }
  /** Music Partial unit: one reviewed rendition whose album and edition match the pin exactly. */
  async runMusicRendition<T>(job: MigrationMusicJob, target: { albumIdentityId: string; editionId: string; representationId: string }, action: () => Promise<T>): Promise<T> {
    if (this.captainPilotWrites) return deny();
    if (!await this.partial()) return this.context.run(undefined, action);
    if (![target.albumIdentityId, target.editionId, target.representationId].every((value) => typeof value === "string" && UUID.test(value))) return deny();
    const context = await this.resolved(`music-rendition:${target.representationId.toLowerCase()}`, null);
    if (context.resource.domain !== "music" || context.resource.albumId !== target.albumIdentityId.toLowerCase() || context.resource.editionId !== target.editionId.toLowerCase()) return deny();
    return this.context.run({ ...context, kind: "music", musicJob: job }, action);
  }
  async runJob<T>(type: string, payload: unknown, action: () => Promise<T>): Promise<T> {
    if (!await this.partial()) {
      if (this.captainPilotWrites && type === "import.grab") return deny();
      return this.context.run(undefined, action);
    }
    if (type === "downloads.poll") return this.context.run({ kind: "poll" }, action);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return deny();
    const data = payload as Record<string, unknown>;
    if (type === "acquire.search") {
      if (typeof data.resourceRef !== "string" || (data.representationSlot != null && typeof data.representationSlot !== "string")) return deny();
      return this.runResource(data.resourceRef, data.representationSlot as string | null | undefined, action);
    }
    if (type === "music.rendition.acquire" || type === "music.rendition.desired.acquire") {
      const target = data.target as Record<string, unknown> | null | undefined;
      if (!target || typeof target !== "object" || typeof target.albumIdentityId !== "string" || typeof target.editionId !== "string" || typeof target.representationId !== "string") return deny();
      return this.runMusicRendition(type, { albumIdentityId: target.albumIdentityId, editionId: target.editionId, representationId: target.representationId }, action);
    }
    if (type === "music.import-continue") {
      if (typeof data.transferId !== "string") return deny();
      const transfer = await this.db.selectFrom("soulseek_transfers").select(["resource_ref", "album_identity_id"]).where("id", "=", data.transferId).executeTakeFirst();
      const rendition = /^music-rendition(?:-desired)?:([0-9a-f-]{36})$/i.exec(transfer?.resource_ref ?? "");
      if (!transfer || !rendition) return deny();
      const representation = await this.db.selectFrom("music_representations").select("edition_id").where("id", "=", rendition[1]!).executeTakeFirst();
      if (!representation) return deny();
      return this.runMusicRendition(type, { albumIdentityId: transfer.album_identity_id, editionId: representation.edition_id, representationId: rendition[1]! }, action);
    }
    if (type !== "import.grab" || typeof data.grabId !== "string") return deny();
    const grab = await this.db.selectFrom("grabs").select(["resource_ref", "representation_slot_key", "representation_slot"]).where("id", "=", data.grabId).executeTakeFirst();
    if (!grab?.resource_ref) return deny();
    const slot = grab.representation_slot_key ?? grab.representation_slot;
    const context = this.captainPilotWrites
      ? await this.captainContext(grab.resource_ref, slot)
      : await this.resolved(grab.resource_ref, slot);
    return this.context.run({ ...context, kind: "import" }, action);
  }
  async allows(op: string, risk: RiskClass): Promise<boolean> {
    const context = this.context.getStore();
    if (!context || risk === "destructive" || risk === "schedule") return false;
    if (context.kind === "poll") return risk === "mutate" && ["enqueue:downloads.poll", "job:downloads.poll"].includes(op) && await this.partial();
    if (context.kind === "music") {
      if (risk !== "acquire" && risk !== "mutate") return false;
      if (!MUSIC_OPS[context.musicJob!][risk].includes(op)) return false;
    } else {
      if (risk !== (context.kind === "acquire" ? "acquire" : "mutate")) return false;
      const metadata = context.resource.domain === "book" ? ["books.import.fulfill"] : context.resource.domain === "audiobook" ? ["audiobooks.import.fulfill"] : [];
      const allowed = context.kind === "acquire"
        ? ["acquire.search", "download.add", "enqueue:acquire.search", "job:acquire.search"]
        : context.kind === "import" ? ["import.grab", "import.execute", "enqueue:import.grab", "job:import.grab", ...metadata]
        : [`outbox:${context.outboxKind}`];
      if (!allowed.includes(op)) return false;
    }
    try {
      const current = await this.resolved(context.resource.resourceRef, context.resource.slotKey);
      if (current.version !== context.version || current.resource.profileId !== context.resource.profileId || current.resource.rootFolderId !== context.resource.rootFolderId || pinShape(current.resource) !== pinShape(context.resource)) return false;
      if (context.captainMount && (await observeCaptainPilotMount() !== context.captainMount ||
          !await this.captainModeCurrent(context.version))) return false;
      for (const file of context.publication ?? []) {
        if (context.captainMount && !await verifyCaptainPilotTarget(file.path)) return false;
        const assets = await this.db.selectFrom("file_assets").select("id").where("path", "=", file.path).where("missing_since", "is", null).execute();
        if (assets.length !== 1 || assets[0]!.id !== file.assetId) return false;
        const policy = await resolveFileRepresentationLifecycle(this.db, file.assetId);
        if (policy.profileId !== file.resource.profileId || policy.slotKey !== file.resource.slotKey || (context.outboxKind === "tdarr.scan" ? !policy.lifecycle.publishToTdarr : !policy.lifecycle.publishToMediaServer)) return false;
        await validateMigrationScopeDestinations(this.db, context.scope, file.resource, [file.path]);
      }
      const finalState = await this.state();
      return finalState?.mode === "partial" && finalState.version === context.version;
    } catch { return false; }
  }
  async verifyTarget(target: string): Promise<boolean> {
    const context = this.context.getStore();
    if (this.captainPilotWrites && (context?.kind !== "import" || !context.captainMount ||
        !await verifyCaptainPilotTarget(target))) return false;
    if (!await this.partial()) {
      if (context?.kind === "import" || context?.kind === "music") return false;
      const flag = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
      return flag?.value !== "1";
    }
    if (!context || (context.kind !== "import" && context.kind !== "music") || !await this.allows("import.execute", "mutate")) return false;
    try { await validateMigrationScopeDestinations(this.db, context.scope, context.resource, [target]); return await this.allows("import.execute", "mutate"); } catch { return false; }
  }
  /**
   * The resources one import maps files to: the unit itself, a pack's pinned episodes or a Music
   * rendition's pinned tracks (`track:<id>`). Anything else refuses the whole import.
   */
  async allowsImportResources(resources: string[]): Promise<boolean> {
    const context = this.context.getStore();
    if (!await this.partial()) return context?.kind !== "import" && context?.kind !== "music";
    if (!context || (context.kind !== "import" && context.kind !== "music") || resources.length === 0) return false;
    const covered = (ref: string) => context.kind === "music"
      ? context.resource.trackRefs?.includes(ref) === true
      : ref === context.resource.resourceRef || context.resource.episodeRefs?.includes(ref) === true;
    return resources.every(covered) && await this.allows("import.execute", "mutate");
  }
  /**
   * Scope fences for import paths that had no migration hook before ledger #218 (Music, Book).
   * Outside Partial they are a strict no-op: Observe/normal outcomes stay with the mutation guard.
   */
  async verifyScopedTarget(target: string): Promise<boolean> { return (await this.partial()) ? this.verifyTarget(target) : true; }
  async allowsScopedImportResources(resources: string[]): Promise<boolean> { return (await this.partial()) ? this.allowsImportResources(resources) : true; }
  /** Partial: a season pack skips episodes whose slot already has a file (2026-10-26 owner decision). */
  async skipsOccupiedPackEpisodes(): Promise<boolean> { return this.partial(); }
  /**
   * Multi-season packs are adopted/imported only (2026-10-29 decision 3): an adopted pack grab is
   * accepted only while the current import context is exactly that reviewed pack.
   */
  async allowsAdoptedPack(resourceRef: string, pinnedEpisodeRefs?: readonly string[]): Promise<boolean> {
    const context = this.context.getStore();
    // 2026-10-30: outside Partial an adopted pack imports on its pin alone (keep-existing, never
    // replace); Observe/deny-all is refused earlier by the import.grab mutation guard
    if (!await this.partial()) return context?.kind !== "import" && pinnedEpisodeRefs !== undefined && pinnedEpisodeRefs.length > 0;
    if (context?.kind !== "import") return false;
    const scoped = context.resource.episodeRefs ?? [];
    // ledger #219: when the adoption pin is known, the reviewed scope must cover every pinned episode
    if (pinnedEpisodeRefs && (pinnedEpisodeRefs.length === 0 || pinnedEpisodeRefs.some((ref) => !scoped.includes(ref)))) return false;
    return context.resource.resourceRef === canonicalPackRef(resourceRef) && scoped.length > 0 && await this.allows("import.execute", "mutate");
  }
  async allowsGrab(grabId: string): Promise<boolean> {
    if (!await this.partial()) {
      if (this.captainPilotWrites) return false;
      const flag = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
      return flag?.value !== "1";
    }
    try { return await this.runJob("import.grab", { grabId }, async () => await this.allows("import.grab", "mutate")); } catch { return false; }
  }
  async allowsDispatch(resourceRef?: string, slot?: string | null, releaseTitle?: string): Promise<boolean> {
    if (!await this.partial()) return !this.captainPilotWrites;
    const context = this.context.getStore();
    if (!resourceRef || context?.kind !== "acquire" || resourceRef !== context.resource.resourceRef) return false;
    if (this.captainPilotWrites && !context.captainMount) return false;
    // a reviewed pack sends only a release for exactly its own season(s), never a wider range or
    // the full series (slot realization before any send passes no release; the actual send does)
    if (context.resource.episodeRefs && releaseTitle !== undefined) {
      const pinned = context.resource.seasonNumbers ?? [Number(resourceRef.split(":")[2])];
      const parsed = [...new Set(parseRelease(releaseTitle).seasons)].sort((a, b) => a - b);
      if (parsed.length !== pinned.length || parsed.some((season, index) => season !== pinned[index])) return false;
    }
    try {
      const actual = await this.resolved(resourceRef, context.resource.domain === "audiobook" ? (slot ?? AUDIOBOOK_SLOT) : slot);
      return actual.resource.slotKey === context.resource.slotKey && actual.resource.rootFolderId === context.resource.rootFolderId && await this.allows("download.add", "acquire");
    } catch { return false; }
  }
  async runOutbox<T>(kind: string, payload: unknown, action: () => Promise<T>): Promise<T> {
    if (!await this.partial()) return this.context.run(undefined, action);
    if (kind !== "tdarr.scan" && kind !== "mediaserver.refresh") return deny();
    const data = payload as { paths?: unknown } | null;
    if (!data || !Array.isArray(data.paths) || data.paths.length === 0 || data.paths.length > 500 || data.paths.some((p) => typeof p !== "string")) return deny();
    let selected: Omit<Context, "kind"> | undefined;
    const publication: NonNullable<Context["publication"]> = [];
    for (const filePath of data.paths as string[]) {
      const assets = await this.db.selectFrom("file_assets").select("id").where("path", "=", filePath).where("missing_since", "is", null).execute();
      if (assets.length !== 1) return deny();
      const asset = assets[0]!;
      const lifecycle = await resolveFileRepresentationLifecycle(this.db, asset.id);
      if (!lifecycle.slotKey || (kind === "tdarr.scan" ? !lifecycle.lifecycle.publishToTdarr : !lifecycle.lifecycle.publishToMediaServer)) return deny();
      const movies = await this.db.selectFrom("movie_representation_files").innerJoin("movie_representations", "movie_representations.id", "movie_representation_files.representation_id").innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id").select("movie_editions.movie_identity_id as id").where("movie_representation_files.file_asset_id", "=", asset.id).execute();
      const episodes = await this.db.selectFrom("episode_representation_files").innerJoin("episode_representations", "episode_representations.id", "episode_representation_files.representation_id").select("episode_representations.episode_identity_id as id").where("episode_representation_files.file_asset_id", "=", asset.id).execute();
      const refs = [...movies.map((m) => `movie:${m.id}`), ...episodes.map((e) => `episode:${e.id}`)];
      if (refs.length === 0) return deny();
      for (const ref of refs) {
        const context = this.captainPilotWrites
          ? await this.captainContext(ref, lifecycle.slotKey)
          : await this.resolved(ref, lifecycle.slotKey, true);
        if (this.captainPilotWrites && !await verifyCaptainPilotTarget(filePath)) return deny();
        if (selected && (selected.resource.slotKey !== context.resource.slotKey || selected.resource.rootFolderId !== context.resource.rootFolderId || selected.resource.profileId !== context.resource.profileId)) return deny();
        await validateMigrationScopeDestinations(this.db, context.scope, context.resource, [filePath]);
        selected = context;
        publication.push({ resource: context.resource, path: filePath, assetId: asset.id });
      }
    }
    if (!selected) return deny();
    return this.context.run({ ...selected, kind: "outbox", outboxKind: kind, publication }, action);
  }
}
