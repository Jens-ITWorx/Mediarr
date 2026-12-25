import {
  MovieRepository,
  RepresentationProfileRepository,
  DomainBehaviorRegistry,
  getDomain,
  readEpisodeSlotMonitoring,
  readEpisodeSlotSeasonGates,
  seriesSlotFallback,
  type RepresentationSlot,
} from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import type { DecisionPolicy } from "@mediarr/release-engine";
import type { OrchestratorDeps, AcquisitionOrchestrator, AcquireResult } from "./orchestrator.js";
import { albumIdOf, musicAlbumNotWanted } from "./music-album.js";

type ItemOptions = NonNullable<Parameters<AcquisitionOrchestrator["acquireItem"]>[2]>;
interface ItemRequest {
  resourceRef: string;
  defaultPolicy: DecisionPolicy;
  options: ItemOptions;
}
export interface AcquisitionItemPorts {
  acquireItem: (request: ItemRequest) => ReturnType<AcquisitionOrchestrator["acquireItem"]>;
}
interface ItemServices {
  acquire: AcquisitionOrchestrator["acquire"];
  acquireBook: AcquisitionOrchestrator["acquireBook"];
  bookDenied: () => AcquireResult;
}
class ItemHandlers {
  readonly #movies: MovieRepository;
  readonly #repProfiles: RepresentationProfileRepository;
  constructor(
    private readonly deps: OrchestratorDeps,
    private readonly services: ItemServices
  ) {
    this.#movies = new MovieRepository(deps.db);
    this.#repProfiles = new RepresentationProfileRepository(deps.db);
  }
  async book({ resourceRef, options }: ItemRequest) {
    const format = options.representationSlot?.toLowerCase() ?? null;
    const monitoring = new BookMonitoringService(this.deps.db);
    const bookTargetId = format
      ? await monitoring.wantedTargetId(resourceRef, format, options.bookTargetId)
      : null;
    if (!format || !bookTargetId || (options.trigger === "campaign" && !options.bookTargetId)) {
      return { perSlot: [{ slot: format ?? "default", result: this.services.bookDenied() }] };
    }
    const result = await this.services.acquireBook(
      resourceRef,
      format,
      bookTargetId,
      false,
      options
    );
    return { perSlot: [{ slot: format, result }] };
  }
  /**
   * Music album: only a monitored, released album with tracks still missing is searched. An album
   * whose files are all present but below the quality policy floor is reported, never re-grabbed:
   * Music replaces track files only through the reviewed upgrade, after which the tracks are
   * missing again and this path fills them under the same floor.
   */
  async album({ resourceRef, defaultPolicy, options }: ItemRequest) {
    const ports = this.deps.musicAlbum;
    const albumId = albumIdOf(resourceRef);
    const state = ports && albumId ? await ports.wanted(albumId) : null;
    if (!ports || state?.status !== "missing")
      return { perSlot: [{ slot: "default", result: musicAlbumNotWanted(state, Boolean(ports)) }] };
    const result = await this.services.acquire(resourceRef, defaultPolicy, options);
    return { perSlot: [{ slot: "default", result }] };
  }
  async season({ resourceRef, defaultPolicy, options }: ItemRequest) {
    // C3 — season packs are representation-scoped too: the persona's slot (when set) tags the grab
    // so import fulfills ONLY that representation's episode slots, and is never re-derived later.
    // A season pack fans out to many per-episode reps, so there is no single realized-rep UUID; the
    // canonical slot KEY is the durable identity import ensures each episode's rep against (V4-C3).
    const slot = options.representationSlot ?? null;
    const result = await this.services.acquire(resourceRef, defaultPolicy, {
      ...options,
      validateCurrentSetup: true,
      ...(slot ? { representationTag: slot, representationSlotKey: slot } : {}),
    });
    return { perSlot: [{ slot: slot ?? "default", result }] };
  }
  async movie({
    resourceRef,
    defaultPolicy,
    options,
  }: ItemRequest): ReturnType<AcquisitionOrchestrator["acquireItem"]> {
    const movieId = resourceRef.slice("movie:".length);
    const movieRow = await this.deps.db
      .selectFrom("movies")
      .select(["identity_id", "representation_profile_id"])
      .where("identity_id", "=", movieId)
      .executeTakeFirst();
    if (!movieRow) {
      return {
        perSlot: [
          {
            slot: "default",
            result: await this.services.acquire(resourceRef, defaultPolicy, options),
          },
        ],
      };
    }
    const profile = await this.#repProfiles.resolveForItem(
      "movie",
      movieRow.representation_profile_id
    );
    const slots: RepresentationSlot[] = profile?.slots ?? [];
    const multi = slots.filter((s) => s.key !== "default");
    // no profile, or a single "default" slot → legacy single-representation behavior
    if (multi.length === 0) {
      const defaultSlot = slots.find((s) => s.key === "default");
      const profileId = defaultSlot?.qualityProfileId;
      const policy =
        profileId && this.deps.loadPolicyForProfile
          ? await this.deps.loadPolicyForProfile(profileId)
          : defaultPolicy;
      return {
        perSlot: [
          {
            slot: "default",
            result: await this.services.acquire(resourceRef, policy, {
              ...options,
              validateCurrentSetup: true,
              ...(defaultSlot
                ? {
                    representationSlotKey: defaultSlot.key,
                    representationTag: defaultSlot.clientTag ?? defaultSlot.key,
                  }
                : {}),
            }),
          },
        ],
      };
    }

    const movie = await this.#movies.get(movieId);
    const edition = movie?.editions.find((e) => e.isDefault) ?? movie?.editions[0];
    const perSlot: { slot: string; result: AcquireResult }[] = [];
    for (const slot of slots) {
      // C3 — representation-scoped search: when the caller names a representation (a persona's own
      // slot, e.g. Radarr-4K → "2160p"), pursue ONLY that slot; never fan out to the other rep.
      if (options.representationSlot && slot.key !== options.representationSlot) continue;
      // Eligibility (M18/M20): a slot is pursued when it has an EXPLICITLY MONITORED
      // representation row (a compat persona / user activated it), OR — when no row exists yet —
      // when the profile marks it required. An existing but unmonitored row is skipped: this is
      // how the HD vs UHD Seerr personas pursue only the representation they each requested.
      let repRow: { id: string; monitored: number } | undefined;
      if (edition) {
        repRow = await this.deps.db
          .selectFrom("movie_representations")
          .select(["id", "monitored"])
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", slot.key)
          .executeTakeFirst();
      }
      if (repRow) {
        if (repRow.monitored !== 1) continue; // explicitly unmonitored representation
      } else if (!slot.required) {
        continue;
      }
      // Pin a preexisting identity; accepted acquisition realizes missing rows transactionally.
      const representationSlotId = repRow?.id ?? null;
      const slotPolicy =
        slot.qualityProfileId && this.deps.loadPolicyForProfile
          ? await this.deps.loadPolicyForProfile(slot.qualityProfileId)
          : defaultPolicy;
      const result = await this.services.acquire(resourceRef, slotPolicy, {
        ...options,
        representationTag: slot.clientTag ?? slot.key,
        representationSlotId,
        representationSlotKey: slot.key,
        validateCurrentSetup: true,
      });
      perSlot.push({ slot: slot.key, result });
    }
    return { perSlot };
  }
  async episode(
    episodeId: string,
    resourceRef: string,
    defaultPolicy: DecisionPolicy,
    options: {
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      representationSlot?: string | null;
      signal?: AbortSignal;
      qualityRelaxation?: NonNullable<ItemOptions["qualityRelaxation"]> | null;
    } = {}
  ): Promise<{ perSlot: { slot: string; result: AcquireResult }[] }> {
    const ep = await this.deps.db
      .selectFrom("episodes")
      .select(["identity_id", "series_identity_id"])
      .where("identity_id", "=", episodeId)
      .executeTakeFirst();
    if (!ep)
      return {
        perSlot: [
          {
            slot: "default",
            result: await this.services.acquire(resourceRef, defaultPolicy, options),
          },
        ],
      };
    const seriesRow = await this.deps.db
      .selectFrom("series")
      .select(["representation_profile_id"])
      .where("identity_id", "=", ep.series_identity_id)
      .executeTakeFirst();
    const profile = await this.#repProfiles.resolveForItem(
      "series",
      seriesRow?.representation_profile_id ?? null
    );
    const slots: RepresentationSlot[] = profile?.slots ?? [];
    const multi = slots.filter((s) => s.key !== "default");
    if (multi.length === 0) {
      const defaultSlot = slots.find((s) => s.key === "default");
      const profileId = defaultSlot?.qualityProfileId;
      const policy =
        profileId && this.deps.loadPolicyForProfile
          ? await this.deps.loadPolicyForProfile(profileId)
          : defaultPolicy;
      return {
        perSlot: [
          {
            slot: "default",
            result: await this.services.acquire(resourceRef, policy, {
              ...options,
              validateCurrentSetup: true,
              ...(defaultSlot
                ? {
                    representationSlotKey: defaultSlot.key,
                    representationTag: defaultSlot.clientTag ?? defaultSlot.key,
                  }
                : {}),
            }),
          },
        ],
      };
    }

    const perSlot: { slot: string; result: AcquireResult }[] = [];
    const wishes = await readEpisodeSlotMonitoring(this.deps.db, [episodeId]);
    const seasonGates = await readEpisodeSlotSeasonGates(this.deps.db, [episodeId]);
    for (const slot of slots) {
      // C3 — representation-scoped search: a persona (Sonarr-4K → "2160p") pursues ONLY its own slot.
      if (options.representationSlot && slot.key !== options.representationSlot) continue;
      if (!seriesSlotFallback(seasonGates, episodeId, slot.key, true)) continue;
      const repRow = await this.deps.db
        .selectFrom("episode_representations")
        .select(["id", "monitored"])
        .where("episode_identity_id", "=", episodeId)
        .where("slot_key", "=", slot.key)
        .executeTakeFirst();
      // pursue a slot only when it has a MONITORED representation row (persona activated it), or —
      // absent a row — when the profile marks it required. This is how HD vs UHD personas each pursue
      // only their own representation.
      if (repRow) {
        if (repRow.monitored !== 1) continue;
      } else if (!seriesSlotFallback(wishes, episodeId, slot.key, slot.required)) {
        continue;
      }
      // Presence is not completion: the decision engine evaluates this slot's current
      // quality against its cutoff and upgrade policy, including revision improvements.
      const representationSlotId = repRow?.id ?? null;
      const slotPolicy =
        slot.qualityProfileId && this.deps.loadPolicyForProfile
          ? await this.deps.loadPolicyForProfile(slot.qualityProfileId)
          : defaultPolicy;
      const result = await this.services.acquire(resourceRef, slotPolicy, {
        ...options,
        representationTag: slot.clientTag ?? slot.key,
        representationSlotId,
        representationSlotKey: slot.key,
        validateCurrentSetup: true,
      });
      perSlot.push({ slot: slot.key, result });
    }
    return { perSlot };
  }
}
export function createAcquisitionItemRegistry(deps: OrchestratorDeps, services: ItemServices) {
  const handlers = new ItemHandlers(deps, services);
  const registry = new DomainBehaviorRegistry<AcquisitionItemPorts>();
  registry.register({
    declaration: getDomain("movie"),
    resourceKinds: ["movie"],
    ports: { acquireItem: (request) => handlers.movie(request) },
  });
  registry.register({
    declaration: getDomain("book"),
    resourceKinds: ["book-work", "book-edition"],
    ports: { acquireItem: (request) => handlers.book(request) },
  });
  registry.register({
    declaration: getDomain("series"),
    resourceKinds: ["episode", "season"],
    ports: {
      acquireItem: (request) =>
        request.resourceRef.startsWith("episode:")
          ? handlers.episode(
              request.resourceRef.slice("episode:".length),
              request.resourceRef,
              request.defaultPolicy,
              request.options
            )
          : handlers.season(request),
    },
  });
  const single: AcquisitionItemPorts["acquireItem"] = async ({
    resourceRef,
    defaultPolicy,
    options,
  }) => ({
    perSlot: [
      { slot: "default", result: await services.acquire(resourceRef, defaultPolicy, options) },
    ],
  });
  registry.register({
    declaration: getDomain("audiobook"),
    resourceKinds: ["audiobook-edition"],
    ports: { acquireItem: single },
  });
  registry.register({
    declaration: getDomain("music"),
    resourceKinds: ["album"],
    ports: { acquireItem: (request) => handlers.album(request) },
  });
  registry.register({
    declaration: getDomain("comic"),
    resourceKinds: ["comic-issue", "comic-volume"],
    ports: { acquireItem: single },
  });
  registry.register({
    declaration: getDomain("adult"),
    resourceKinds: ["adult-scene", "adult-movie"],
    ports: { acquireItem: single },
  });
  return registry;
}
