import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { parseSwitchContent, type SwitchContent } from "@mediarr/domain";

const KIND_ORDER: Readonly<Record<SwitchContent["kind"], number>> = { base: 0, update: 1, dlc: 2 };

/** What one file of a Switch game is: the game itself, an update or DLC. */
export function switchPart(filePath: string | null): SwitchContent | null {
  return filePath ? parseSwitchContent(path.basename(filePath)) : null;
}

/** The base game names the entry best; without it the update does, as it carries the game's name. */
function titleRank(title: string): number {
  const content = parseSwitchContent(title);
  return content ? KIND_ORDER[content.kind] : 3;
}

/**
 * The registered game that a Switch file belongs to, by title id. Takes over the file's name when
 * that names the game better: the base game after an update or DLC was found first.
 */
export async function switchGameFor(
  tx: Db,
  platformId: string,
  title: string
): Promise<{ identity_id: string } | undefined> {
  const content = parseSwitchContent(title);
  if (!content) return undefined;
  // Twelve digits are shared by every id of the game; the exact check follows below.
  const prefix = `%[${content.baseTitleId.slice(0, 12).toLowerCase()}%`;
  const rows = await tx
    .selectFrom("games as g")
    .leftJoin("game_editions as e", "e.game_identity_id", "g.identity_id")
    .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["g.identity_id", "g.title", "f.path"])
    .where("g.platform_id", "=", platformId)
    .where((eb) =>
      eb.or([
        sql<boolean>`lower(g.title) like ${prefix}`,
        sql<boolean>`lower(f.path) like ${prefix}`,
      ])
    )
    .execute();
  const match = rows
    .filter((row) =>
      [parseSwitchContent(row.title), switchPart(row.path)].some(
        (found) => found?.baseTitleId === content.baseTitleId
      )
    )
    .sort((a, b) => titleRank(a.title) - titleRank(b.title) || a.identity_id.localeCompare(b.identity_id))[0];
  if (!match) return undefined;
  // Only a title that came from a file name is replaced.
  if (parseSwitchContent(match.title) && titleRank(title) < titleRank(match.title))
    await tx.updateTable("games").set({ title }).where("identity_id", "=", match.identity_id).execute();
  return { identity_id: match.identity_id };
}

/** Records that can name a game, as [table, column]; a game in any of them is kept. */
const GAME_REFERENCES: readonly (readonly [string, string])[] = [
  ["acquisition_delays", "resource_ref"],
  ["acquisition_exclusions", "resource_ref"],
  ["deletion_tombstones", "identity_id"],
  ["external_aliases", "identity_id"],
  ["grabs", "resource_ref"],
  ["held_grabs", "resource_ref"],
  ["identity_conflicts", "identity_a"],
  ["identity_conflicts", "identity_b"],
  ["jobs", "resource_ref"],
  ["list_items", "resolved_identity_id"],
  ["media_collection_members", "member_identity_id"],
  ["media_collection_members", "resource_ref"],
  ["media_requests", "entity_id"],
  ["media_relations", "from_ref"],
  ["media_relations", "to_ref"],
  ["metadata_field_candidates", "identity_id"],
  ["metadata_fields", "identity_id"],
  ["monitorable_sources", "identity_ref"],
  ["notification_title_mutes", "resource_ref"],
  ["release_blocklist", "resource_ref"],
  ["resource_tags", "resource_ref"],
  ["search_attempts", "resource_ref"],
  ["title_aliases", "identity_id"],
];

export interface SwitchMergeReport {
  /** games that now hold their updates and DLC */
  merged: number;
  /** entries for an update or DLC that were removed after their files moved */
  entriesRemoved: number;
  /** games left alone because more than one of their entries is in use */
  held: number;
}

/**
 * Repairs the library scan of Switch games: every update and DLC file had become a game of its own.
 * Moves their files to the game they belong to and removes the emptied entries. Database only;
 * an entry with artwork, tags or any other record is the one that is kept. Safe to run again.
 */
export async function mergeSwitchGameParts(db: Db): Promise<SwitchMergeReport> {
  const report: SwitchMergeReport = { merged: 0, entriesRemoved: 0, held: 0 };
  const rows = await db
    .selectFrom("games as g")
    .innerJoin("game_platforms as p", "p.id", "g.platform_id")
    .innerJoin("game_editions as e", "e.game_identity_id", "g.identity_id")
    .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["g.identity_id as id", "g.platform_id as platformId", "g.title", "g.monitored", "f.path"])
    .where("p.name", "=", "SWITCH")
    .execute();
  const games = new Map<string, { id: string; title: string; monitored: number; platformId: string; bases: Set<string | null> }>();
  for (const row of rows) {
    const game = games.get(row.id) ?? { id: row.id, title: row.title, monitored: row.monitored, platformId: row.platformId, bases: new Set<string | null>() };
    game.bases.add(switchPart(row.path)?.baseTitleId ?? null);
    games.set(row.id, game);
  }
  const families = new Map<string, { id: string; title: string; monitored: number }[]>();
  for (const game of games.values()) {
    const [base] = game.bases;
    // An entry with files of different games, or an unrecognised file, is not touched.
    if (game.bases.size !== 1 || !base) continue;
    const key = `${game.platformId}:${base}`;
    families.set(key, [...(families.get(key) ?? []), game]);
  }
  for (const family of families.values()) {
    if (family.length < 2) continue;
    const ordered = [...family].sort((a, b) => titleRank(a.title) - titleRank(b.title) || a.id.localeCompare(b.id));
    const ids = ordered.map((game) => game.id);
    const outcome = await db.transaction().execute(async (trx) => {
      const inUse = new Set<string>();
      for (const [table, column] of GAME_REFERENCES) {
        const found = await trx
          .selectFrom(table as never)
          .select(sql<string>`${sql.ref(column)}`.as("ref"))
          .distinct()
          .where(sql.ref(column), "in", ids.flatMap((id) => [id, `game:${id}`]) as never)
          .execute();
        for (const { ref } of found as { ref: string }[]) inUse.add(ref.replace(/^game:/, ""));
      }
      if (inUse.size > 1) return "held" as const;
      const keep = ordered.find((game) => inUse.has(game.id)) ?? ordered[0]!;
      const others = ids.filter((id) => id !== keep.id);
      await trx
        .updateTable("game_editions")
        .set({ game_identity_id: keep.id })
        .where("game_identity_id", "in", others)
        .execute();
      await trx
        .updateTable("games")
        .set({
          title: parseSwitchContent(keep.title) ? ordered[0]!.title : keep.title,
          monitored: ordered.some((game) => game.monitored) ? 1 : 0,
        })
        .where("identity_id", "=", keep.id)
        .execute();
      await trx.deleteFrom("media_identities").where("id", "in", others).where("kind", "=", "game").execute();
      return others.length;
    });
    if (outcome === "held") report.held++;
    else {
      report.merged++;
      report.entriesRemoved += outcome;
    }
  }
  return report;
}
