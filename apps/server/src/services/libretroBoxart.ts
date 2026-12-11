import path from "node:path";
import type { Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";

/**
 * OM095 (owner decision 2026-11-11): box art from libretro-thumbnails as a fallback for games that
 * have no other image. Off unless the operator enables it. Only the system name and the game's
 * No-Intro style file name are sent; the image is linked like any provider artwork (artwork route
 * host allowlist) and the game keeps any poster it already has.
 */
export const LIBRETRO_SETTING = "games.libretroBoxart";
export const LIBRETRO_HOST = "thumbnails.libretro.com";

/** Mediarr platform code → libretro-thumbnails system directory. Unlisted platforms are skipped. */
export const LIBRETRO_SYSTEMS: Readonly<Record<string, string>> = {
  NES: "Nintendo - Nintendo Entertainment System",
  SNES: "Nintendo - Super Nintendo Entertainment System",
  N64: "Nintendo - Nintendo 64",
  GB: "Nintendo - Game Boy",
  GBC: "Nintendo - Game Boy Color",
  GBA: "Nintendo - Game Boy Advance",
  NDS: "Nintendo - Nintendo DS",
  "3DS": "Nintendo - Nintendo 3DS",
  NGC: "Nintendo - GameCube",
  WII: "Nintendo - Wii",
  PS1: "Sony - PlayStation",
  PS2: "Sony - PlayStation 2",
  PSP: "Sony - PlayStation Portable",
};

/** libretro replaces these characters with "_" in thumbnail file names. */
export function libretroThumbnailName(fileName: string): string | null {
  const base = path.basename(fileName).replace(/\.[A-Za-z0-9]{1,5}$/, "").trim();
  if (!base || base.length > 200) return null;
  return base.replace(/[&*/:`<>?\|"]/g, "_");
}

export function libretroBoxartUrl(platform: string, fileName: string): string | null {
  const system = LIBRETRO_SYSTEMS[platform.toUpperCase()];
  const name = libretroThumbnailName(fileName);
  if (!system || !name) return null;
  return `https://${LIBRETRO_HOST}/${encodeURIComponent(system)}/Named_Boxarts/${encodeURIComponent(name)}.png`;
}

export async function libretroEnabled(db: Db): Promise<boolean> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", LIBRETRO_SETTING).executeTakeFirst();
  return row?.value === "1";
}

/**
 * One pass: games without a poster whose platform libretro covers and that have a file. A HEAD
 * request proves the image exists before anything is stored; a miss stores nothing (the next pass
 * tries again). Bounded per pass.
 */
export async function fillLibretroBoxart(
  db: Db,
  http: HttpRequester,
  limit = 100
): Promise<{ checked: number; stored: number }> {
  if (!(await libretroEnabled(db))) return { checked: 0, stored: 0 };
  const rows = await db
    .selectFrom("games as g")
    .innerJoin("game_platforms as p", "p.id", "g.platform_id")
    .innerJoin("game_editions as e", "e.game_identity_id", "g.identity_id")
    .innerJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["g.identity_id", "p.name as platform", "f.path"])
    .where("f.missing_since", "is", null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("metadata_fields as m")
            .select("m.identity_id")
            .whereRef("m.identity_id", "=", "g.identity_id")
            .where("m.field", "=", "poster")
        )
      )
    )
    .orderBy("g.identity_id")
    .limit(limit * 4)
    .execute();
  const seen = new Set<string>();
  let checked = 0;
  let stored = 0;
  for (const row of rows) {
    if (seen.has(row.identity_id) || checked >= limit) continue;
    const url = libretroBoxartUrl(row.platform, row.path);
    if (!url) continue;
    seen.add(row.identity_id);
    checked++;
    let found = false;
    try {
      const res = await http.request(url, { method: "HEAD", timeoutMs: 10_000, maxResponseBytes: 1024 });
      found = res.statusCode === 200;
    } catch {
      found = false;
    }
    if (!found) continue;
    await db
      .insertInto("metadata_fields")
      .values({
        identity_id: row.identity_id,
        field: "poster",
        value: JSON.stringify(url),
        source_provider: "libretro",
        source_id: null,
        fetched_at: new Date().toISOString(),
        confidence: 0.5,
        locked: 0,
        locked_at: null,
        stale: 0,
      })
      .onConflict((conflict) => conflict.columns(["identity_id", "field"]).doNothing())
      .execute();
    stored++;
  }
  return { checked, stored };
}
