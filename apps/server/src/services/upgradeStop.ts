import { sql, type Db } from "@mediarr/database";
import { readUpgradeStopRules, type UpgradeStopRule } from "./acquisitionOptIns.js";

/**
 * FE014 — stop automatic upgrade searches for watched or long-owned items (opt-in per quality
 * profile, default off). Only the automatic Hunt upgrade/cutoff campaigns honour it; manual
 * searches, missing searches and existing files are untouched, and nothing is ever deleted.
 * Evidence: a play an enabled media server reported for the current file bytes, and the oldest
 * current file's creation time. No evidence never stops anything.
 */
const YEAR = 365.25 * 24 * 60 * 60 * 1000;

export interface UpgradeStopFacts {
  watched: boolean;
  /** creation time of the oldest current file; null = unknown */
  firstFileAt: string | null;
}
export type UpgradeStopReason = "watched" | "age";

/** Pure decision: which part of the rule stops upgrades for this item, or null. */
export function upgradeStopReason(rule: UpgradeStopRule | undefined, facts: UpgradeStopFacts, now: Date): UpgradeStopReason | null {
  if (!rule) return null;
  if (rule.watched && facts.watched) return "watched";
  if (rule.afterYears !== null && facts.firstFileAt) {
    const owned = now.getTime() - Date.parse(facts.firstFileAt);
    if (Number.isFinite(owned) && owned >= rule.afterYears * YEAR) return "age";
  }
  return null;
}

const PLAYED = sql<boolean>`ws.played = 1 and wi.enabled = 1 and fa.missing_since is null
  and ws.file_size_bytes = fa.size_bytes
  and (ws.file_mtime = fa.mtime or (ws.file_mtime is null and fa.mtime is null))`;

function itemFiles(kind: "movie" | "episode", id: string) {
  return kind === "movie"
    ? sql`select m.file_asset_id from movie_editions e join movie_edition_files m on m.edition_id=e.id where e.movie_identity_id=${id}
        union select m.file_asset_id from movie_editions e join movie_representations r on r.edition_id=e.id join movie_representation_files m on m.representation_id=r.id where e.movie_identity_id=${id}`
    : sql`select m.file_asset_id from episode_file_mappings m where m.episode_identity_id=${id}
        union select m.file_asset_id from episode_representations r join episode_representation_files m on m.representation_id=r.id where r.episode_identity_id=${id}`;
}

export async function upgradeStopFacts(db: Db, kind: "movie" | "episode", id: string): Promise<UpgradeStopFacts> {
  const files = itemFiles(kind, id);
  const oldest = await sql<{ first: string | null }>`select min(fa.created_at) first from file_assets fa where fa.missing_since is null and fa.id in (${files})`.execute(db);
  const played = await sql<{ n: number | string }>`select count(*) n from media_server_play_states ws join integrations wi on wi.id=ws.integration_id
    join file_assets fa on fa.id=ws.file_asset_id where ${PLAYED} and fa.id in (${files})`.execute(db);
  return { watched: Number(played.rows[0]?.n ?? 0) > 0, firstFileAt: oldest.rows[0]?.first ?? null };
}

/** Loaded once per Hunt page; an empty map means the rule is off everywhere (default path). */
export async function loadUpgradeStopRules(db: Db): Promise<Map<string, UpgradeStopRule>> {
  return new Map(Object.entries(await readUpgradeStopRules(db)));
}

/** Read-only explanation for the title page: which profile rules exist and what they decide now. */
export async function explainUpgradeStop(db: Db, kind: "movie" | "series", id: string, now = new Date()) {
  const rules = await readUpgradeStopRules(db);
  const names = new Map((await db.selectFrom("quality_profiles").select(["id", "name"]).execute()).map((row) => [row.id, row.name]));
  const configured = Object.entries(rules).map(([profileId, rule]) => ({ profileId, profileName: names.get(profileId) ?? null, rule }));
  if (!configured.length) return { configured, items: 0, stopped: { watched: 0, age: 0 } };
  const itemIds =
    kind === "movie"
      ? [id]
      : (await db.selectFrom("episodes").select("identity_id").where("series_identity_id", "=", id).where("season_number", ">", 0).limit(500).execute()).map((row) => row.identity_id);
  const stopped = { watched: 0, age: 0 };
  // The explanation uses the strictest configured rule as a summary; Hunt applies the slot's own profile.
  const strictest: UpgradeStopRule = {
    watched: configured.some((entry) => entry.rule.watched),
    afterYears: configured.reduce<number | null>((min, entry) => (entry.rule.afterYears === null ? min : min === null ? entry.rule.afterYears : Math.min(min, entry.rule.afterYears)), null),
  };
  for (const itemId of itemIds) {
    const reason = upgradeStopReason(strictest, await upgradeStopFacts(db, kind === "movie" ? "movie" : "episode", itemId), now);
    if (reason) stopped[reason]++;
  }
  return { configured, items: itemIds.length, stopped };
}
