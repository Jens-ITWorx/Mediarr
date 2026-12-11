import type { Db } from "@mediarr/database";

export interface GrabReleaseSource {
  /** the indexer's current name; null = no indexer (adopted) or since removed */
  indexerName: string | null;
  /** when the indexer says the release was published; null = not recorded */
  publishedAt: string | null;
}

interface GrabLike {
  id: string;
  release_title: string;
  indexer_id: string | null;
  correlation_id: string;
}

/**
 * OP045: which indexer delivered a grab and how old its release was. The name comes from the
 * indexer row; the publish date from the decision snapshot recorded for the same correlation (its
 * candidate with the grab's title, the source from the grab's indexer). Nothing is guessed: a
 * missing snapshot, candidate or date stays null.
 */
export async function grabReleaseSources(
  db: Db,
  rows: readonly GrabLike[]
): Promise<Map<string, GrabReleaseSource>> {
  const out = new Map<string, GrabReleaseSource>();
  if (!rows.length) return out;
  const indexerIds = [...new Set(rows.flatMap((r) => (r.indexer_id ? [r.indexer_id] : [])))];
  const names = new Map(
    (indexerIds.length
      ? await db.selectFrom("indexers").select(["id", "name"]).where("id", "in", indexerIds).execute()
      : []
    ).map((i) => [i.id, i.name])
  );
  const correlations = [...new Set(rows.map((r) => r.correlation_id))];
  const snapshots = await db
    .selectFrom("decision_snapshots")
    .select(["correlation_id", "candidates", "decided_at"])
    .where("correlation_id", "in", correlations)
    .orderBy("decided_at", "desc")
    .execute();
  for (const row of rows) {
    let publishedAt: string | null = null;
    for (const snapshot of snapshots) {
      if (snapshot.correlation_id !== row.correlation_id) continue;
      publishedAt = publishDateIn(snapshot.candidates, row.release_title, row.indexer_id);
      if (publishedAt) break;
    }
    out.set(row.id, {
      indexerName: row.indexer_id ? (names.get(row.indexer_id) ?? null) : null,
      publishedAt,
    });
  }
  return out;
}

/** The publish date of `title` from `indexerId` in a decision snapshot's candidate JSON. */
export function publishDateIn(
  candidatesJson: string,
  title: string,
  indexerId: string | null
): string | null {
  let candidates: unknown;
  try {
    candidates = JSON.parse(candidatesJson);
  } catch {
    return null;
  }
  if (!Array.isArray(candidates)) return null;
  for (const candidate of candidates as {
    title?: unknown;
    provenance?: { indexerId?: unknown; publishDate?: unknown }[];
  }[]) {
    if (candidate?.title !== title || !Array.isArray(candidate.provenance)) continue;
    const sources = candidate.provenance.filter(
      (source) => typeof source?.publishDate === "string" && !Number.isNaN(Date.parse(source.publishDate))
    );
    // the grab's own indexer; only a grab without one may use a single unambiguous source
    const chosen = indexerId
      ? sources.find((source) => source.indexerId === indexerId)
      : sources.length === 1
        ? sources[0]
        : undefined;
    if (chosen) return chosen.publishDate as string;
  }
  return null;
}
