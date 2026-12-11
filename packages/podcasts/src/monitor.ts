import type { HttpRequester } from "@mediarr/networking";
import type { DiscoverRequest, DiscoverResult, DiscoveredItem, MonitorProvider } from "@mediarr/monitoring";
import { parsePodcastFeed, type ParsedFeed } from "./feed.js";
import { fetchFeed, type FeedAuth, type FeedConditional } from "./feed-access.js";

/**
 * What the provider needs from the subscription store to poll efficiently (master TODO 115–117):
 * the stored validators + credentials for a locator, and a way to record new validators and a
 * followed redirect. Absent store = plain unconditional polling (tests, ad-hoc use).
 */
export interface PodcastFeedStore {
  access(locator: string): Promise<{ conditional: FeedConditional | null; auth: FeedAuth | null }>;
  record(locator: string, update: { etag: string | null; lastModified: string | null; finalUrl: string | null; clearAuth?: boolean }): Promise<void>;
}

/**
 * Podcast monitoring reuses the ONE MonitorableSource machinery (M26): a PodcastMonitorProvider
 * fetches + parses the show's RSS feed and yields episodes as discovered items; the shared
 * MonitorEngine owns the durable cursor, monitoring modes, dedupe ledger, uniform filters and
 * acquisition. There is NO PodcastScheduler — `monitor.tick` drives podcasts exactly like comic
 * series / YouTube channels / artist feeds.
 */
export class PodcastMonitorProvider implements MonitorProvider {
  readonly key = "podcast-feed";
  readonly kinds = ["podcast"];
  constructor(
    private readonly http: HttpRequester,
    private readonly store?: PodcastFeedStore
  ) {}

  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const access = this.store ? await this.store.access(request.locator) : { conditional: null, auth: null };
    // conditional polling only makes sense for the future direction from a known cursor;
    // a backfill must read the whole document
    const conditional = request.direction === "future" && request.cursor ? access.conditional : null;
    const fetched = await fetchFeed(this.http, request.locator, { conditional, auth: access.auth });
    if (fetched.notModified) {
      if (this.store && fetched.permanentRedirect) await this.store.record(request.locator, {
        etag: fetched.etag, lastModified: fetched.lastModified, finalUrl: fetched.finalUrl,
        ...(fetched.clearAuth ? { clearAuth: true } : {}),
      });
      return { items: [], cursor: request.cursor ?? { lastExternalId: null, lastPublishedAt: null } };
    }
    const feed: ParsedFeed = parsePodcastFeed(fetched.xml);
    if (feed.episodes.length === 0 && feed.show.title === "Untitled Podcast")
      throw new Error("Not a podcast feed");

    // ascending order by (publishedAt, guid) for a stable cursor
    const ordered = feed.episodes.slice().sort((a, b) => compareKeys(keyOf(a.publishedAt, a.guid), keyOf(b.publishedAt, b.guid)));
    const hasCursor = request.cursor?.lastExternalId != null || request.cursor?.lastPublishedAt != null;
    const cursorKey = hasCursor ? keyOf(request.cursor?.lastPublishedAt ?? null, request.cursor?.lastExternalId ?? "") : null;

    let selected =
      request.direction === "future"
        ? cursorKey
          ? ordered.filter((e) => keyOf(e.publishedAt, e.guid) > cursorKey)
          : ordered
        : cursorKey
          ? ordered.filter((e) => keyOf(e.publishedAt, e.guid) < cursorKey).reverse()
          : ordered.slice().reverse();
    const available = selected.length;
    selected = selected.slice(0, request.limit);
    if (this.store) {
      // A 304 is only safe after future discovery consumed the whole feed. Backfill has an
      // independent cursor and cannot certify that future discovery has drained its backlog.
      const drained = request.direction === "future" && selected.length === available;
      await this.store.record(request.locator, {
        etag: drained ? fetched.etag : null,
        lastModified: drained ? fetched.lastModified : null,
        finalUrl: fetched.permanentRedirect ? fetched.finalUrl : null,
        ...(fetched.clearAuth ? { clearAuth: true } : {}),
      });
    }

    const items: DiscoveredItem[] = selected.map((e) => ({
      externalId: e.guid,
      title: e.title,
      publishedAt: e.publishedAt ?? null,
      metadata: {
        type: "podcast-episode",
        enclosureUrl: e.enclosureUrl,
        enclosureType: e.enclosureType,
        durationSeconds: e.durationSeconds,
        season: e.season,
        episode: e.episode,
        description: e.description,
        enclosureLength: e.enclosureLength,
        episodeType: e.episodeType,
        imageUrl: e.imageUrl,
        link: e.link,
        chaptersUrl: e.chaptersUrl,
        transcriptUrl: e.transcriptUrl,
        extras: e.extras,
      },
    }));

    const last = selected.at(-1);
    const cursor =
      last
        ? { lastExternalId: last.guid, lastPublishedAt: last.publishedAt ?? null }
        : (request.cursor ?? { lastExternalId: null, lastPublishedAt: null });
    return { items, cursor };
  }
}

function keyOf(publishedAt: string | null, guid: string): string {
  // The separator sorts before dates, so undated items remain older than dated items. Sort and
  // cursor filtering must use the same ordering; locale collation differs from string comparison.
  return `${publishedAt ?? ""}\u0000${guid}`;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
