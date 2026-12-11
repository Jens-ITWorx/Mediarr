import {
  CREATOR_FOLLOW_PROVIDER,
  creatorFollowKind,
  creatorFollowPolicySchema,
  type CreatorFollowEntry,
  type CreatorFollowIdentity,
} from "@mediarr/contracts/requests/creator-follow";
import type { TmdbProvider, OpenLibraryProvider } from "@mediarr/metadata";
import type { MonitorProvider, DiscoverRequest, DiscoverResult } from "@mediarr/monitoring";

export interface CreatorCataloguePorts {
  tmdb: Pick<
    TmdbProvider,
    "creatorPerson" | "creatorCredits" | "creatorTitleEvidence" | "searchCreators"
  >;
  openlibrary: Pick<OpenLibraryProvider, "creatorAuthor" | "creatorAuthorWorks" | "searchCreators">;
  schedule: <T>(
    provider: "tmdb" | "openlibrary",
    priority: "foreground" | "background",
    work: () => Promise<T>,
    signal?: AbortSignal
  ) => Promise<T>;
}
export const creatorLocator = (identity: CreatorFollowIdentity) => JSON.stringify(identity);
/** Stateless discovery on the ONE existing durable monitor. A rotating bounded page prevents
 * catalogue size/undated entries from starving later announcements. Missing dates remain null. */
export class CreatorFollowProvider implements MonitorProvider {
  readonly key = CREATOR_FOLLOW_PROVIDER;
  readonly kinds = ["movie", "series", "book"].map((domain) =>
    creatorFollowKind(domain as "movie" | "series" | "book")
  );
  constructor(private readonly ports: CreatorCataloguePorts) {}
  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const policy = creatorFollowPolicySchema.parse(request.policy),
      identity = policy.selection.identity;
    if (request.locator !== creatorLocator(identity))
      throw new Error("Creator follow identity changed");
    if (request.direction !== "future")
      throw new Error("Creator follows do not adopt historical backfills");
    const offset = request.cursor?.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000)
      throw new Error("Invalid creator catalogue cursor");
    const today = policy.followedAt.slice(0, 10);
    let entries: CreatorFollowEntry[], nextOffset: number;
    if (identity.provider === "openlibrary") {
      const page = await this.ports.schedule("openlibrary", "background", () =>
        this.ports.openlibrary.creatorAuthorWorks(identity.personId, offset, today)
      );
      entries = page.entries;
      nextOffset = page.nextOffset;
    } else {
      const catalogue = await this.ports.schedule("tmdb", "background", () =>
        this.ports.tmdb.creatorCredits(identity.personId, identity.role, identity.domain, today)
      );
      const start = offset >= catalogue.length ? 0 : offset;
      entries = catalogue.slice(start, start + Math.max(1, Math.min(10, request.limit)));
      nextOffset = start + entries.length >= catalogue.length ? 0 : start + entries.length;
      const hydrated: CreatorFollowEntry[] = [];
      for (const entry of entries) {
        if (entry.adult === true) continue;
        // Detail carries genuine Planned/In Production/Post Production status; a missing date alone
        // never invents either a release day or an announcement. Historical entries aren't probed.
        hydrated.push(
          entry.announcement === "unknown" || entry.adult === null
            ? await this.ports.schedule("tmdb", "background", () =>
                this.ports.tmdb.creatorTitleEvidence(identity.domain, entry.providerId, today)
              )
            : entry
        );
      }
      entries = hydrated;
    }
    const observedAt = new Date().toISOString();
    return {
      items: entries
        .filter(
          (entry) =>
            ["planned", "future-date", "future-year"].includes(entry.announcement) &&
            (identity.provider === "openlibrary" || entry.adult === false)
        )
        .map((entry) => ({
          externalId: `${identity.provider}:${entry.domain}:${entry.providerId}`,
          title: entry.title,
          publishedAt: entry.date ? `${entry.date}T00:00:00.000Z` : null,
          metadata: { identity, entry, observedAt },
        })),
      cursor: { offset: nextOffset },
    };
  }
}
