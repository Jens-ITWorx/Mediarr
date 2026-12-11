import type {
  DiscoverRequest,
  DiscoverResult,
  DiscoveredItem,
  MonitorProvider,
} from "@mediarr/monitoring";
import type { ExtractorProvider } from "./extractor.js";
import { isGenericItemOf } from "./identity.js";

/**
 * Creator/channel/playlist monitoring reuses the ONE MonitorableSource machinery (M26) — no
 * YouTubeScheduler / ChannelScheduler / PlaylistScheduler. A channel or playlist is just another
 * monitorable source whose discovery is delegated to the generic ExtractorProvider (yt-dlp today).
 * The shared MonitorEngine owns the durable cursor, modes, dedupe ledger, filters and backfill;
 * `monitor.tick` drives creator media exactly like podcasts / comic series / artist feeds.
 */
/** Per discovery pass; the rest of the listing is probed on the next pass. */
const MAX_PROBES_PER_PASS = 25;

export class CreatorDiscoveryProvider implements MonitorProvider {
  readonly key = "creator-extractor";
  readonly kinds = ["youtube-channel", "youtube-playlist", "creator"];
  constructor(private readonly extractor: ExtractorProvider) {}

  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const offset = request.direction === "backfill" ? (request.cursor?.offset ?? 0) : 0;
    const listed = await this.extractor.listSource(request.locator, {
      limit: request.limit,
      offset,
    });
    // A generic-site subscription only ever hands that site's own item pages onward (before any
    // probe): a listing entry pointing elsewhere is dropped here, never fetched.
    const site = typeof request.policy?.mediaProvider === "string" ? request.policy.mediaProvider : null;
    const items = site ? listed.filter((item) => isGenericItemOf(site, item.url)) : listed;
    // stable ascending order by (publishedAt, providerMediaId); flat listings are newest-first so
    // reversing yields oldest-first for a monotonic future cursor.
    const ordered = items.slice().reverse();
    const cursorKey = request.cursor
      ? `${request.cursor.lastPublishedAt ?? ""}|${request.cursor.lastExternalId ?? ""}`
      : "";

    const previousIndex = request.cursor?.lastExternalId
      ? items.findIndex((item) => item.providerMediaId === request.cursor!.lastExternalId)
      : -1;
    let selected =
      request.direction === "backfill"
        ? items
        : previousIndex >= 0
          ? items.slice(0, previousIndex).reverse()
          : cursorKey
            ? ordered.filter((e) =>
                e.publishedAt
                  ? keyOf(e.publishedAt, e.providerMediaId) > cursorKey
                  : Boolean(request.cursor?.lastExternalId)
              )
            : ordered;
    selected = selected.slice(0, request.limit);

    // Flat listings often omit dates. Hydrate only fields needed by an explicit filter,
    // with bounded concurrency; a failed probe leaves unknown metadata to fail the filter.
    if (request.requiredMetadata?.length) {
      const wantsDetails = request.requiredMetadata.includes("formatDetails");
      // Probes are sequential and capped per pass (sites rate-limit them). An item whose required
      // details could not be read is NOT evaluated: the selection stops before it, so the cursor
      // stays there and the next pass retries it instead of filtering it out for good. Upcoming
      // and live streams are not probed: they belong to the final-VOD lifecycle.
      let probes = 0;
      let stopAt = selected.length;
      for (let index = 0; index < selected.length; index++) {
        const item = selected[index]!;
        const live = item.liveStatus === "is_upcoming" || item.liveStatus === "is_live";
        const needsBasic = request.requiredMetadata.some(
          (field) => field !== "formatDetails" && item[field] == null
        );
        if (live || (!wantsDetails && !needsBasic)) continue;
        if (probes >= MAX_PROBES_PER_PASS) {
          stopAt = index;
          break;
        }
        probes++;
        const metadata = await this.extractor.probe(item.url).catch(() => null);
        if (!metadata) {
          stopAt = index;
          break;
        }
        const video = wantsDetails ? metadata.formats.filter((format) => !format.audioOnly) : [];
        const heights = video
          .map((format) => format.height)
          .filter((height): height is number => typeof height === "number");
        selected[index] = {
          ...item,
          publishedAt: item.publishedAt ?? metadata.publishedAt,
          durationSeconds: item.durationSeconds ?? metadata.durationSeconds,
          ...(wantsDetails
            ? {
                tags: metadata.tags,
                maxHeight: heights.length ? Math.max(...heights) : null,
                hdr: video.length ? video.some((format) => format.hdr != null) : null,
                videoCodecs: [
                  ...new Set(
                    video
                      .map((format) => format.vcodec)
                      .filter((codec): codec is string => Boolean(codec) && codec !== "none")
                  ),
                ],
                language: metadata.language,
              }
            : {}),
        };
      }
      selected = selected.slice(0, stopAt);
    }

    const discovered: DiscoveredItem[] = selected.map((e) => ({
      externalId: e.providerMediaId,
      title: e.title,
      publishedAt: e.publishedAt ?? null,
      metadata: {
        type: e.contentKind, // provider-declared kind (short/livestream/...) drives content-kind filters
        url: e.url,
        contentKind: e.contentKind,
        liveStatus: e.liveStatus,
        channelId: e.channelId,
        channelName: e.channelName,
        durationSeconds: e.durationSeconds,
        ...(e.tags !== undefined ? { tags: e.tags } : {}),
        ...(e.maxHeight !== undefined ? { maxHeight: e.maxHeight } : {}),
        ...(e.hdr !== undefined ? { hdr: e.hdr } : {}),
        ...(e.videoCodecs !== undefined ? { videoCodecs: e.videoCodecs } : {}),
        ...(e.language !== undefined ? { language: e.language } : {}),
      },
    }));

    const last = selected.at(-1);
    const cursor =
      last && request.direction === "future"
        ? {
            lastExternalId: last.providerMediaId,
            lastPublishedAt: last.publishedAt ?? request.cursor?.lastPublishedAt ?? null,
          }
        : request.direction === "backfill"
          ? {
              offset: offset + items.length,
              lastExternalId: last?.providerMediaId ?? null,
              lastPublishedAt: last?.publishedAt ?? null,
            }
          : {
              ...request.cursor,
              lastExternalId: items[0]?.providerMediaId ?? request.cursor?.lastExternalId ?? null,
            };
    return { items: discovered, cursor };
  }
}

function keyOf(publishedAt: string | null, id: string): string {
  return `${publishedAt ?? ""}|${id}`;
}
