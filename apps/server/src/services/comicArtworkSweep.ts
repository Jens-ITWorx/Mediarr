import type { Db } from "@mediarr/database";
import { artworkPresence } from "../routes/artwork.js";

/**
 * OM063 — fetch covers for every comic series that has none, as ONE durable job with progress and
 * a report. Each series goes through the existing governed comics enrichment (ComicVine/Metron as
 * evidence through the shared metadata orchestrator); nothing here talks to a provider directly.
 * Bounded per run; a second run continues with whatever still has no cover.
 */
export const COMIC_ARTWORK_SWEEP_LIMIT = 500;

export interface ComicArtworkSweepReport {
  /** series without a cover when the job started (bounded by the limit) */
  considered: number;
  /** of those, series that now have a cover */
  covered: number;
  /** providers answered, but no cover was found */
  noCover: number;
  /** enrichment failed for this series (provider outage, rate limit) */
  failed: number;
  /** series without a cover beyond this run's limit */
  remaining: number;
  /** set when no comics metadata provider is configured: nothing was attempted */
  skipped: "no-provider" | null;
}

export async function runComicArtworkSweep(input: {
  db: Db;
  providerReady: boolean;
  enrich: (seriesId: string) => Promise<unknown>;
  signal: AbortSignal;
  setProgress: (done: number, total: number) => Promise<void>;
}): Promise<ComicArtworkSweepReport> {
  const all = (
    await input.db.selectFrom("comic_series").select("identity_id").orderBy("title").execute()
  ).map((row) => row.identity_id);
  const withCover = new Set<string>();
  for (let offset = 0; offset < all.length; offset += 250)
    for (const id of await artworkPresence(input.db, all.slice(offset, offset + 250), "poster"))
      withCover.add(id);
  const missing = all.filter((id) => !withCover.has(id));
  const batch = missing.slice(0, COMIC_ARTWORK_SWEEP_LIMIT);
  const report: ComicArtworkSweepReport = {
    considered: batch.length,
    covered: 0,
    noCover: 0,
    failed: 0,
    remaining: Math.max(0, missing.length - batch.length),
    skipped: null,
  };
  if (!input.providerReady) return { ...report, skipped: "no-provider" };
  for (let index = 0; index < batch.length; index += 1) {
    input.signal.throwIfAborted();
    const id = batch[index]!;
    try {
      await input.enrich(id);
      const present = await artworkPresence(input.db, [id], "poster");
      if (present.has(id)) report.covered += 1;
      else report.noCover += 1;
    } catch {
      report.failed += 1;
    }
    await input.setProgress(index + 1, batch.length);
  }
  return report;
}
