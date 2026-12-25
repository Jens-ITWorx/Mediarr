import type { Db } from "@mediarr/database";
import { DomainBehaviorRegistry, getDomain, type DomainBehavior } from "@mediarr/domain";
import type { EventLog, JobEngine } from "@mediarr/jobs";
import type { MonitorEngineCallbacks } from "@mediarr/monitoring";
import {
  AdultRepository,
  importStashScene,
  ADULT_SOURCE_KINDS,
  type StashScene,
} from "@mediarr/adult";
import { PodcastRepository } from "@mediarr/podcasts";
import { PeriodicalRepository, type PeriodicalFormat } from "@mediarr/periodicals";
import { CreatorRepository, isGenericItemOf, type ContentKind } from "@mediarr/creator";
import { ComicRepository } from "@mediarr/comics";
import { adultEnabled } from "./adultScope.js";
import { LIVE_STATES, recordPendingVod } from "./creatorLiveSweep.js";

type MonitorInput = Parameters<NonNullable<MonitorEngineCallbacks["onAcquire"]>>[0];
type MonitorResult = Awaited<ReturnType<NonNullable<MonitorEngineCallbacks["onAcquire"]>>>;
export interface MonitorDomainPorts {
  acquire: (input: MonitorInput) => Promise<MonitorResult>;
  privateEvents: boolean;
}
export interface MonitorDomainDependencies {
  db: Db;
  events: EventLog;
  engine: JobEngine;
  authorize: () => Promise<{ allowed: boolean; reason: string }>;
  creatorFollow?: (input: MonitorInput) => Promise<MonitorResult>;
}

/** Domain adapters compose existing explicit aggregates; all scheduling remains in MonitorEngine. */
export function createMonitorDomainRegistry({
  db,
  engine,
  creatorFollow,
}: Pick<MonitorDomainDependencies, "db" | "engine" | "creatorFollow">) {
  const registry = new DomainBehaviorRegistry<MonitorDomainPorts>();
  for (const domain of ["movie", "series", "book"] as const)
    registry.register({
      declaration: getDomain(domain),
      sourceKinds: [`creator-follow-${domain}`],
      ports: {
        privateEvents: false,
        acquire: (input) =>
          creatorFollow
            ? creatorFollow(input)
            : Promise.resolve({
                acquired: false,
                reason: "Creator follow materialization is unavailable",
              }),
      },
    });
  registry.register({
    declaration: getDomain("adult"),
    sourceKinds: ADULT_SOURCE_KINDS,
    ports: {
      privateEvents: true,
      acquire: async ({ item }) => {
        if (!(await adultEnabled(db))) return { acquired: false, reason: "adult domain disabled" };
        const scene = (item.metadata as { stashdb?: StashScene } | undefined)?.stashdb;
        if (!scene?.id) return { acquired: false, reason: "no StashDB scene" };
        const sceneId = await importStashScene(new AdultRepository(db), scene, true);
        const current = await new AdultRepository(db).item(sceneId);
        if (!current.wanted)
          return { acquired: false, reason: "already in the library or unmonitored" };
        const ref = `adult-scene:${sceneId}`;
        await engine.enqueue(
          "acquire.search",
          { resourceRef: ref },
          { resourceRef: ref, idempotencyKey: `adult-search:${sceneId}` }
        );
        return { acquired: true };
      },
    },
  });
  registry.register({
    declaration: getDomain("podcast"),
    sourceKinds: ["podcast"],
    ports: {
      privateEvents: false,
      acquire: async ({ source, item }) => {
        if (!source.identity_ref) return { acquired: false, reason: "source identity missing" };
        const meta = (item.metadata ?? {}) as {
          enclosureUrl?: string | null;
          enclosureType?: string | null;
          enclosureLength?: number | null;
          durationSeconds?: number | null;
          season?: number | null;
          episode?: number | null;
          episodeType?: "full" | "trailer" | "bonus" | null;
          description?: string | null;
          imageUrl?: string | null;
          link?: string | null;
          chaptersUrl?: string | null;
          transcriptUrl?: string | null;
          extras?: {
            persons: {
              name: string;
              role: string | null;
              group: string | null;
              href: string | null;
              img: string | null;
            }[];
            alternateEnclosures: {
              type: string | null;
              length: number | null;
              bitrate: number | null;
              title: string | null;
              sources: string[];
              default: boolean;
            }[];
          } | null;
        };
        const episodeId = await new PodcastRepository(db).upsertEpisode(source.identity_ref, {
          guid: item.externalId,
          title: item.title,
          enclosureUrl: meta.enclosureUrl ?? null,
          enclosureType: meta.enclosureType ?? null,
          enclosureLength: meta.enclosureLength ?? null,
          publishedAt: item.publishedAt ?? null,
          durationSeconds: meta.durationSeconds ?? null,
          season: meta.season ?? null,
          episode: meta.episode ?? null,
          episodeType: meta.episodeType ?? null,
          description: meta.description ?? null,
          imageUrl: meta.imageUrl ?? null,
          link: meta.link ?? null,
          chaptersUrl: meta.chaptersUrl ?? null,
          transcriptUrl: meta.transcriptUrl ?? null,
          extras: meta.extras ?? { persons: [], alternateEnclosures: [] },
        });
        await engine.enqueue(
          "podcasts.download",
          { episodeId },
          { idempotencyKey: `podcast:${episodeId}` }
        );
        return { acquired: true, reason: "queued podcast episode download" };
      },
    },
  });
  registry.register({
    declaration: getDomain("periodical"),
    sourceKinds: ["periodical"],
    ports: {
      privateEvents: false,
      acquire: async ({ source, item }) => {
        if (!source.identity_ref) return { acquired: false, reason: "source identity missing" };
        const meta = (item.metadata ?? {}) as {
          enclosureUrl?: string | null;
          enclosureType?: string | null;
          enclosureLength?: number | null;
          format?: PeriodicalFormat | null;
        };
        const periodicals = new PeriodicalRepository(db);
        const issueId = await periodicals.upsertIssue(source.identity_ref, {
          guid: item.externalId,
          title: item.title,
          publishedAt: item.publishedAt ?? null,
          enclosureUrl: meta.enclosureUrl ?? null,
          enclosureType: meta.enclosureType ?? null,
          enclosureLength: meta.enclosureLength ?? null,
          format: meta.format ?? null,
        });
        // the monitor accepted this item, so it is monitored (wanted if its format is accepted)
        await periodicals.setIssueMonitored(issueId, true);
        if (!(await periodicals.getIssue(issueId))?.wanted)
          return { acquired: false, reason: "issue not wanted (format or monitoring)" };
        await engine.enqueue(
          "periodicals.download",
          { issueId },
          { idempotencyKey: `periodical:${issueId}` }
        );
        return { acquired: true, reason: "queued periodical issue download" };
      },
    },
  });
  registry.register({
    declaration: getDomain("video"),
    sourceKinds: ["youtube-channel", "youtube-playlist", "creator"],
    ports: {
      privateEvents: false,
      acquire: async ({ source, item }) => {
        const meta = (item.metadata ?? {}) as {
          url?: string;
          contentKind?: string;
          liveStatus?: string | null;
          channelId?: string | null;
          channelName?: string | null;
          durationSeconds?: number | null;
        };
        const creatorRepo = new CreatorRepository(db);
        // Generic-site subscriptions (TODO 306) carry their site family; a listed item that points
        // anywhere else is never handed to the extractor.
        const mediaProvider =
          (JSON.parse(source.policy) as { mediaProvider?: string }).mediaProvider ?? null;
        if (mediaProvider && !isGenericItemOf(mediaProvider, meta.url ?? ""))
          return { acquired: false, reason: `listed item is not a ${mediaProvider} media page` };
        const creatorId = meta.channelId
          ? await creatorRepo.findOrCreateCreator({
              ...(mediaProvider ? { provider: mediaProvider } : {}),
              providerChannelId: meta.channelId,
              name: meta.channelName ?? "Creator",
            })
          : null;
        const { id: mediaId } = await creatorRepo.upsertMedia({
          ...(mediaProvider ? { provider: mediaProvider } : {}),
          providerMediaId: item.externalId,
          creatorIdentityId: creatorId,
          title: item.title,
          url: meta.url ?? item.externalId,
          contentKind: (meta.contentKind as ContentKind | undefined) ?? "unknown",
          liveStatus: meta.liveStatus ?? null,
          publishedAt: item.publishedAt ?? null,
          durationSeconds: meta.durationSeconds ?? null,
        });
        // membership = provenance, not a copy — the same video in a channel + N playlists stays ONE
        // media with N memberships, and the effective policy is resolved deterministically across them.
        const sourceKind = source.kind === "youtube-playlist" ? "playlist" : "channel";
        await creatorRepo.addMembership(mediaId, source.id, sourceKind);
        const creatorPolicy = JSON.parse(source.policy) as {
          representationProfileId?: string;
          liveArchival?: string;
        };
        const representation = creatorPolicy.representationProfileId ?? "archive";
        // A stream that is live now is recorded from its start when the subscription asks for it.
        if (meta.liveStatus === "is_live" && creatorPolicy.liveArchival === "record") {
          // the final-VOD lifecycle stays as the fallback: a failed or over-long recording still
          // gets the finished VOD, and a successful one makes the pending row a no-op
          await recordPendingVod(db, mediaId, representation, source.id);
          await engine.enqueue(
            "creator.acquire",
            { mediaId, representation, live: true },
            { idempotencyKey: `creator:${mediaId}`, correlationId: `live:${mediaId}` }
          );
          return { acquired: true, reason: "recording the live stream" };
        }
        // Otherwise an upcoming or live stream is never downloaded mid-stream: it waits for its final VOD.
        if (LIVE_STATES.has(meta.liveStatus ?? "")) {
          await recordPendingVod(db, mediaId, representation, source.id);
          return {
            acquired: false,
            handedOff: true,
            reason: "live stream; waiting for the final VOD",
          };
        }
        await engine.enqueue(
          "creator.acquire",
          { mediaId, representation, resolveSourcePolicy: true },
          { idempotencyKey: `creator:${mediaId}` }
        );
        return { acquired: true, reason: "queued creator media acquisition" };
      },
    },
  });
  registry.register({
    declaration: getDomain("comic"),
    sourceKinds: ["comic-series"],
    ports: {
      privateEvents: false,
      acquire: async ({ source, item }) => {
        const seriesId = source.identity_ref;
        if (!seriesId) return { acquired: false, reason: "source identity missing" };
        const { issueIdentifier } = (item.metadata ?? {}) as { issueIdentifier?: string };
        if (!issueIdentifier?.trim())
          return { acquired: false, reason: "comic issue missing identifier" };
        return db.transaction().execute(async (trx) => {
          const comics = new ComicRepository(trx);
          const parent = await comics.getSeries(seriesId);
          if (!parent || !parent.monitored)
            return { acquired: false, reason: "comic series no longer followed" };
          // A first poll can replay an entire volume. Never turn a skipped issue back on,
          // replace a manual edition, or create a second Wanted entry for padded numbers.
          const [current, other] = await comics.matchingIssues(seriesId, issueIdentifier);
          if (other) return { acquired: false, reason: "ambiguous comic issue requires review" };
          if (current)
            return { acquired: false, handedOff: true, reason: "existing comic issue keeps its library settings" };
          await comics.upsertIssue(seriesId, {
            issueIdentifier,
            title: item.title === `Issue ${issueIdentifier}` ? null : item.title,
            storeDate: item.publishedAt?.slice(0, 10) ?? null,
            monitored: true,
          }, "insert");
          return { acquired: true, reason: "monitored comic issue queued for hunt" };
        });
      },
    },
  });
  return registry;
}

/** The shared authority/privacy envelope runs before any adapter can mutate or enqueue. */
export function createMonitorAcquisitionDispatcher(
  deps: MonitorDomainDependencies,
  registry = createMonitorDomainRegistry(deps)
): NonNullable<MonitorEngineCallbacks["onAcquire"]> {
  return async (input) => {
    const { source, item, discoveredItemId } = input;
    const registration = registry.forSource(source.kind);
    if (!registration) return { acquired: false, reason: "awaiting domain acquisition wiring" };
    const privateEvents = registration.ports.privateEvents === true;
    await deps.events.append("monitor.item.accepted", {
      ...(privateEvents
        ? { resourceRef: source.kind + ":" + (source.identity_ref ?? source.id) }
        : source.identity_ref
          ? { resourceRef: "identity:" + source.identity_ref }
          : {}),
      payload: {
        sourceId: source.id,
        kind: source.kind,
        externalId: item.externalId,
        ...(privateEvents ? {} : { title: item.title }),
        discoveredItemId,
      },
    });
    const authorization = await deps.authorize();
    if (!authorization.allowed) return { acquired: false, reason: authorization.reason };
    const acquire = registry.requirePort(registration, "acquire");
    return acquire(input);
  };
}

export function registerMonitorDomain(
  registry: DomainBehaviorRegistry<MonitorDomainPorts>,
  domain: DomainBehavior<MonitorDomainPorts>
) {
  registry.register(domain);
}
