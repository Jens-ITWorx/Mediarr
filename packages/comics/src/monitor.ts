import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { DiscoverRequest, DiscoverResult, DiscoveredItem, MonitorProvider } from "@mediarr/monitoring";

/**
 * Comic-series monitoring reuses the ONE MonitorableSource machinery (M26): a
 * ComicSeriesMonitorProvider discovers upcoming/new issues for a monitored series and the shared
 * MonitorEngine owns the cursor, modes, dedupe ledger, filters and acquisition. There is NO
 * comics-specific scheduler — `monitor.tick` drives comic series exactly like podcasts/YouTube/
 * artist feeds.
 *
 * Discovery is provider-AGNOSTIC via `ComicIssueSource`: ComicVine is one implementation, never a
 * hard dependency. A source that cannot discover (e.g. ComicVine unconfigured) surfaces an error
 * the engine records against the source, while the existing library stays fully usable.
 */

export interface ComicIssueDescriptor {
  /** durable id for the dedupe ledger (provider issue id, else series+identifier) */
  externalId: string;
  issueIdentifier: string; // raw ("1", "1.5", "Annual 2")
  title?: string | null;
  storeDate?: string | null; // ISO — the weekly-pull "on sale" date when known
}

export interface ComicIssueSource {
  /** lists known/upcoming issues for a series locator (volume id, series id, or feed url) */
  listIssues(locator: string): Promise<ComicIssueDescriptor[]>;
}

export class ComicSeriesMonitorProvider implements MonitorProvider {
  readonly key = "comic-series";
  readonly kinds = ["comic-series"];
  constructor(private readonly source: ComicIssueSource) {}

  async discover(request: DiscoverRequest): Promise<DiscoverResult> {
    const all = await this.source.listIssues(request.locator);
    // Compare descriptors and existing raw checkpoints identically. ComicVine numeric IDs must
    // advance across digit boundaries without changing their durable external identity.
    const ordered = all.slice().sort(comparePosition);
    const hasCursor = request.cursor?.lastExternalId != null || request.cursor?.lastPublishedAt != null;
    const cursor = hasCursor
      ? { storeDate: request.cursor?.lastPublishedAt ?? null, externalId: request.cursor?.lastExternalId ?? "" }
      : null;

    let selected: ComicIssueDescriptor[];
    if (request.direction === "future") {
      selected = cursor ? ordered.filter((d) => comparePosition(d, cursor) > 0) : ordered;
    } else {
      // backfill: older-than-cursor history walk
      selected = cursor ? ordered.filter((d) => comparePosition(d, cursor) < 0).reverse() : ordered.slice().reverse();
    }
    selected = selected.slice(0, request.limit);

    const items: DiscoveredItem[] = selected.map((d) => ({
      externalId: d.externalId,
      title: d.title ?? `Issue ${d.issueIdentifier}`,
      publishedAt: d.storeDate ?? null,
      metadata: { issueIdentifier: d.issueIdentifier, type: "comic-issue" },
    }));

    const last = selected.at(-1);
    const nextCursor =
      last
        ? { lastExternalId: last.externalId, lastPublishedAt: last.storeDate ?? null }
        : (request.cursor ?? { lastExternalId: null, lastPublishedAt: null });
    return { items, cursor: nextCursor };
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePosition(
  a: Pick<ComicIssueDescriptor, "storeDate" | "externalId">,
  b: Pick<ComicIssueDescriptor, "storeDate" | "externalId">
): number {
  const byDate = compareText(a.storeDate ?? "", b.storeDate ?? "");
  if (byDate !== 0) return byDate;
  const aNumber = /^4000-(\d+)$/.exec(a.externalId)?.[1]?.replace(/^0+(?=\d)/, "");
  const bNumber = /^4000-(\d+)$/.exec(b.externalId)?.[1]?.replace(/^0+(?=\d)/, "");
  if (aNumber != null && bNumber != null) {
    const numeric = aNumber.length - bNumber.length || compareText(aNumber, bNumber);
    if (numeric !== 0) return numeric;
  }
  // Mixed provider IDs need a total order too: switching back to lexical
  // comparison for just one numeric ID would make the comparator nontransitive.
  if ((aNumber != null) !== (bNumber != null)) return aNumber != null ? -1 : 1;
  return compareText(a.externalId, b.externalId);
}

/**
 * A ComicVine-backed issue source (evidence only). Queries a volume's issue list. If no credential
 * is configured it throws so the engine records the source's degraded state — the library itself
 * is unaffected. The Comics domain never REQUIRES this; any ComicIssueSource can drive monitoring.
 */
export class ComicVineIssueSource implements ComicIssueSource {
  constructor(
    private readonly http: HttpRequester,
    private readonly getApiKey: () => Promise<string | null>,
    private readonly endpoint = "https://comicvine.gamespot.com/api"
  ) {}

  async listIssues(locator: string): Promise<ComicIssueDescriptor[]> {
    const apiKey = await this.getApiKey();
    if (!apiKey) throw new Error("comicvine issue source: not configured (no credential)");
    const volumeId = locator.startsWith("4050-") ? locator : `4050-${locator}`;
    const url = new URL(`${this.endpoint}/volume/${volumeId}`);
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("format", "json");
    url.searchParams.set("field_list", "issues");

    let res;
    try {
      res = await this.http.request(url.toString(), { method: "GET", headers: { accept: "application/json" } });
    } catch (err) {
      // distinguish HTTP transport failures from ComicVine payload codes (see comicvine adapter)
      if (err instanceof HttpRequestError) throw new Error(`comicvine issue source http ${err.statusCode ?? "error"}`);
      throw err;
    }
    const body = res.json() as { error?: string; status_code?: number; results?: { issues?: CvIssueRef[] } };
    if (body.status_code === 107) throw new Error("comicvine issue source: rate limited (payload status 107)");
    if (body.error && body.error !== "OK") throw new Error(`comicvine issue source: ${body.error}`);
    const issues = body.results?.issues ?? [];
    return issues.map((i) => ({
      externalId: `4000-${i.id}`,
      issueIdentifier: i.issue_number != null ? String(i.issue_number) : "",
      title: i.name ?? null,
      storeDate: null, // the volume issue list carries no dates; a per-issue enrich fills them
    }));
  }
}

interface CvIssueRef {
  id: number;
  issue_number?: string | number | null;
  name?: string | null;
}
