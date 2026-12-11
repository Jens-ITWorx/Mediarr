import type { DiscoverRequest, DiscoverResult, MonitorProvider } from "@mediarr/monitoring";
import { StashDbError, stashSceneDate, type StashDbClient, type StashScene } from "./stashdb.js";

/**
 * Followed studios and performers (TODO 258 slice 5): a StashDB-backed MonitorProvider. The
 * MonitorEngine owns schedule, cursor, modes and acquisition; this only lists a studio's or
 * performer's scenes newest first. The locator is `studio:<stashdb id>` or `performer:<stashdb id>`.
 * Without a key, or while the domain is disabled, it returns nothing and asks for a day's pause.
 */
export const ADULT_SOURCE_KINDS = ["adult-studio", "adult-performer"] as const;
const PER_PAGE = 40;
/** A future poll pages back at most this far (200 scenes) to reach the last processed scene. */
const MAX_FUTURE_PAGES = 5;
const DAY_MS = 86_400_000;

export function adultLocator(kind: "studio" | "performer", stashdbId: string): string {
  return `${kind}:${stashdbId}`;
}

export class StashDbMonitorProvider implements MonitorProvider {
  readonly key = "stashdb";
  readonly kinds = [...ADULT_SOURCE_KINDS];

  constructor(
    private readonly client: Pick<StashDbClient, "scenesOf">,
    private readonly enabled: () => Promise<boolean>,
    private readonly now: () => Date = () => new Date()
  ) {}

  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const pause = (cursor = request.cursor ?? {}): DiscoverResult => ({
      items: [],
      cursor,
      nextPollAfter: new Date(this.now().getTime() + DAY_MS).toISOString(),
    });
    if (!(await this.enabled())) return pause();
    const match = /^(studio|performer):([A-Za-z0-9-]{1,100})$/.exec(request.locator);
    if (!match) return pause();
    const filter = match[1] === "studio" ? { studioId: match[2]! } : { performerId: match[2]! };
    const cursor = request.cursor ?? {};
    const limit = Math.max(1, Math.min(request.limit, PER_PAGE));
    try {
      if (request.direction === "backfill") {
        const offset = cursor.offset ?? 0;
        const page = Math.floor(offset / PER_PAGE) + 1;
        const result = await this.client.scenesOf(filter, page, PER_PAGE);
        const slice = result.scenes.slice(offset % PER_PAGE, (offset % PER_PAGE) + limit);
        return {
          items: slice.map(toItem),
          cursor: { ...cursor, offset: offset + slice.length },
        };
      }
      // Future: newest first, paging back until the newest scene already processed, so a burst of
      // releases between polls is not lost.
      const items = [];
      let newest: StashScene | undefined;
      pages: for (let page = 1; page <= MAX_FUTURE_PAGES; page++) {
        const result = await this.client.scenesOf(filter, page, PER_PAGE);
        if (page === 1) newest = result.scenes[0];
        for (const scene of result.scenes) {
          const date = stashSceneDate(scene);
          if (
            scene.id === cursor.lastExternalId ||
            (cursor.lastPublishedAt && date && date < cursor.lastPublishedAt.slice(0, 10))
          )
            break pages;
          items.push(toItem(scene));
        }
        if (result.scenes.length < PER_PAGE) break;
      }
      // More new scenes than one call may return: hand back the OLDEST ones and keep the cursor,
      // so the next poll continues from there instead of skipping the gap.
      if (items.length > limit) {
        const oldest = items.slice(-limit);
        const boundary = oldest[0]!;
        return {
          items: oldest,
          cursor: { ...cursor, lastExternalId: boundary.externalId, lastPublishedAt: boundary.publishedAt ?? cursor.lastPublishedAt ?? null },
        };
      }
      return {
        items,
        cursor: newest
          ? {
              ...cursor,
              lastExternalId: newest.id,
              lastPublishedAt: stashSceneDate(newest) ?? cursor.lastPublishedAt ?? null,
            }
          : cursor,
      };
    } catch (error) {
      if (error instanceof StashDbError && (error.kind === "not_configured" || error.kind === "unauthorized"))
        return pause();
      if (error instanceof StashDbError && error.kind === "rate_limited")
        return {
          items: [],
          cursor,
          nextPollAfter: new Date(
            this.now().getTime() + (error.retryAfterSeconds ?? 900) * 1000
          ).toISOString(),
        };
      throw error;
    }
  }
}

function toItem(scene: Parameters<typeof stashSceneDate>[0]) {
  return {
    externalId: scene.id,
    title: scene.title ?? `StashDB ${scene.id}`,
    publishedAt: stashSceneDate(scene),
    // the full scene so acquisition can upsert studio and performers without a second request
    metadata: { stashdb: scene as unknown as Record<string, unknown>, durationSeconds: scene.duration ?? null },
  };
}
