import type { HttpRequester } from "@mediarr/networking";
import type {
  DiscoverRequest,
  DiscoverResult,
  DiscoveredItem,
  MonitorProvider,
} from "@mediarr/monitoring";
import { fetchFeed, type FeedConditional } from "@mediarr/podcasts";
import { parsePeriodicalFeed } from "./feed.js";

/** Stored validators for conditional polling, and a place to record new ones and a move. */
export interface PeriodicalFeedStore {
  access(locator: string): Promise<FeedConditional | null>;
  record(
    locator: string,
    update: { etag: string | null; lastModified: string | null; finalUrl: string | null }
  ): Promise<void>;
}

/**
 * Periodical monitoring reuses the ONE MonitorableSource machinery (master TODO 358): the provider
 * fetches and parses the publication feed and yields its issues as discovered items; the shared
 * MonitorEngine owns the cursor, modes (future / backfill), dedupe ledger and acquisition. There
 * is no periodical scheduler.
 */
export class PeriodicalMonitorProvider implements MonitorProvider {
  readonly key = "periodical-feed";
  readonly kinds = ["periodical"];
  constructor(
    private readonly http: HttpRequester,
    private readonly store?: PeriodicalFeedStore
  ) {}

  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const conditional =
      request.direction === "future" && request.cursor && this.store
        ? await this.store.access(request.locator)
        : null;
    const fetched = await fetchFeed(this.http, request.locator, { conditional });
    if (fetched.notModified) {
      if (this.store && fetched.permanentRedirect) await this.store.record(request.locator, {
        etag: fetched.etag, lastModified: fetched.lastModified, finalUrl: fetched.finalUrl,
      });
      return {
        items: [],
        cursor: request.cursor ?? { lastExternalId: null, lastPublishedAt: null },
      };
    }
    // a move or new validators are recorded only once the served document parsed as a feed, so
    // a redirect to a login or error page never rewrites the subscription
    const { items } = parsePeriodicalFeed(fetched.xml);
    const key = (publishedAt: string | null, guid: string) => `${publishedAt ?? ""}\u0000${guid}`;
    const ordered = items
      .slice()
      .sort((a, b) => key(a.publishedAt, a.guid) < key(b.publishedAt, b.guid) ? -1 : key(a.publishedAt, a.guid) > key(b.publishedAt, b.guid) ? 1 : 0);
    const hasCursor = request.cursor?.lastExternalId != null || request.cursor?.lastPublishedAt != null;
    const cursorKey = hasCursor ? key(request.cursor?.lastPublishedAt ?? null, request.cursor?.lastExternalId ?? "") : null;
    let selected =
      request.direction === "future"
        ? cursorKey
          ? ordered.filter((item) => key(item.publishedAt, item.guid) > cursorKey)
          : ordered
        : cursorKey
          ? ordered.filter((item) => key(item.publishedAt, item.guid) < cursorKey).reverse()
          : ordered.slice().reverse();
    const available = selected.length;
    selected = selected.slice(0, request.limit);
    if (this.store) {
      const drained = request.direction === "future" && selected.length === available;
      await this.store.record(request.locator, {
        etag: drained ? fetched.etag : null,
        lastModified: drained ? fetched.lastModified : null,
        finalUrl: fetched.permanentRedirect ? fetched.finalUrl : null,
      });
    }
    const discovered: DiscoveredItem[] = selected.map((item) => ({
      externalId: item.guid,
      title: item.title,
      publishedAt: item.publishedAt,
      metadata: {
        type: "periodical-issue",
        enclosureUrl: item.enclosureUrl,
        enclosureType: item.enclosureType,
        enclosureLength: item.enclosureLength,
        format: item.format,
      },
    }));
    const last = selected.at(-1);
    const cursor =
      last
        ? {
            lastExternalId: last.guid,
            lastPublishedAt: last.publishedAt ?? null,
          }
        : (request.cursor ?? { lastExternalId: null, lastPublishedAt: null });
    return { items: discovered, cursor };
  }
}
