import type { Db } from "@mediarr/database";

const REPORT_MODE = "shadow-decision-comparison";
/** Bounded read: only the newest saved comparison reports are searched for one title. */
export const SHADOW_TITLE_REPORT_LIMIT = 60;
const MAX_ITEMS = 10;

export const SHADOW_TITLE_REF = /^(movie|series):[0-9a-f-]{36}$/i;

export interface ShadowTitleDecision {
  /** when Mediarr ran this comparison search (the saved report's time) */
  comparedAt: string;
  /** when the old app grabbed its release */
  occurredAt: string | null;
  itemTitle: string | null;
  status: string;
  reason: string | null;
  mediarrRelease: string | null;
  mediarrQuality: string | null;
  donorRelease: string | null;
}

export interface ShadowTitleDecisions {
  ref: string;
  reportsRead: number;
  /** more reports exist than were read; an empty list is then not "never compared" */
  truncated: boolean;
  decisions: ShadowTitleDecision[];
}

interface StoredItem {
  resourceRef?: unknown;
  status?: unknown;
  reason?: unknown;
  occurredAt?: unknown;
  itemTitle?: unknown;
  donorReleaseTitle?: unknown;
  mediarr?: { winnerTitle?: unknown; winnerQuality?: unknown } | null;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.slice(0, 300) : null;

/** The comparison items of one saved report plan; anything unreadable yields nothing (fail closed). */
export function reportItems(plan: string | null): StoredItem[] {
  if (!plan) return [];
  try {
    const parsed = JSON.parse(plan) as { items?: unknown };
    return Array.isArray(parsed.items)
      ? parsed.items.filter((item): item is StoredItem => Boolean(item) && typeof item === "object")
      : [];
  } catch {
    return [];
  }
}

/** One stored comparison item as the title page shows it. */
export function titleDecision(item: StoredItem, comparedAt: string): ShadowTitleDecision | null {
  const status = text(item.status);
  if (!status) return null;
  return {
    comparedAt,
    occurredAt: text(item.occurredAt),
    itemTitle: text(item.itemTitle),
    status,
    reason: text(item.reason),
    mediarrRelease: text(item.mediarr?.winnerTitle),
    mediarrQuality: text(item.mediarr?.winnerQuality),
    donorRelease: text(item.donorReleaseTitle),
  };
}

/**
 * SN116: what Mediarr would have done for one movie or series, read from saved Shadow decision
 * comparisons only. It never runs a search or contacts the old app; a series matches the episode
 * grabs that were compared for it.
 */
export async function shadowDecisionsForTitle(db: Db, ref: string): Promise<ShadowTitleDecisions> {
  const [kind, id] = ref.toLowerCase().split(":") as ["movie" | "series", string];
  const app = kind === "movie" ? "radarr" : "sonarr";
  const rows = await db
    .selectFrom("migration_reports")
    .select(["plan", "created_at"])
    .where("mode", "=", REPORT_MODE as never)
    .where("source_app", "=", app)
    .orderBy("created_at", "desc")
    .limit(SHADOW_TITLE_REPORT_LIMIT + 1)
    .execute();
  const truncated = rows.length > SHADOW_TITLE_REPORT_LIMIT;
  const read = rows.slice(0, SHADOW_TITLE_REPORT_LIMIT);
  const candidates: { item: StoredItem; at: string; ref: string }[] = [];
  for (const row of read)
    for (const item of reportItems(row.plan)) {
      const itemRef = typeof item.resourceRef === "string" ? item.resourceRef.toLowerCase() : null;
      if (!itemRef) continue;
      if (kind === "movie" ? itemRef === `movie:${id}` : itemRef.startsWith("episode:"))
        candidates.push({ item, at: row.created_at, ref: itemRef });
    }
  let matching = candidates;
  if (kind === "series") {
    const episodeIds = [...new Set(candidates.map((entry) => entry.ref.slice("episode:".length)))];
    const owned = new Set<string>();
    for (let start = 0; start < episodeIds.length; start += 500) {
      const chunk = episodeIds.slice(start, start + 500);
      if (chunk.length === 0) continue;
      for (const row of await db
        .selectFrom("episodes")
        .select("identity_id")
        .where("series_identity_id", "=", id)
        .where("identity_id", "in", chunk)
        .execute())
        owned.add(row.identity_id.toLowerCase());
    }
    matching = candidates.filter((entry) => owned.has(entry.ref.slice("episode:".length)));
  }
  const decisions = matching
    .map((entry) => titleDecision(entry.item, entry.at))
    .filter((entry): entry is ShadowTitleDecision => entry !== null)
    .slice(0, MAX_ITEMS);
  return { ref: `${kind}:${id}`, reportsRead: read.length, truncated, decisions };
}
