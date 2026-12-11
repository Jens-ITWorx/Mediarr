import type { Db } from "@mediarr/database";
import type { CustomFormatSpec } from "./formats.js";

/**
 * FE022 — children's titles with Dutch/Flemish audio (opt-in, default off).
 *
 * When an administrator sets `acquisition.familyDutchAudioScore`, a movie or series whose stored
 * provider genres include Animation or Family gets ONE extra virtual custom format for this
 * decision: releases whose title the parser reads as Dutch/Flemish audio (`dutch`) score that
 * many points more. Nothing is rejected and no other title is touched; the format shows up in the
 * decision explanation under its own name. Without the setting the policy is returned unchanged.
 */
export const FAMILY_AUDIO_SETTING = "acquisition.familyDutchAudioScore";
export const FAMILY_AUDIO_FORMAT_ID = "mediarr:family-dutch-audio";
export const FAMILY_AUDIO_FORMAT_NAME = "Family title: Dutch audio (opt-in)";
export const FAMILY_GENRES = ["animation", "family"] as const;

export const familyAudioSpec: CustomFormatSpec = {
  conditions: [{ type: "language", languages: ["dutch"] }],
};

export function parseFamilyAudioScore(raw: string | null | undefined): number | null {
  if (!raw || !/^\d{1,5}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= 10_000 ? value : null;
}

export function isFamilyTitle(genres: readonly string[]): boolean {
  return genres.some((genre) => (FAMILY_GENRES as readonly string[]).includes(genre.trim().toLowerCase()));
}

/** movie:<id> → that movie; episode/season/series refs → their series. Anything else: none. */
export async function familyAudioTitleId(db: Db, resourceRef: string): Promise<string | null> {
  const [kind, id] = resourceRef.split(":");
  if (!id) return null;
  if (kind === "movie" || kind === "series") return id;
  if (kind === "season") return id;
  if (kind === "episode") {
    const row = await db.selectFrom("episodes").select("series_identity_id").where("identity_id", "=", id).executeTakeFirst();
    return row?.series_identity_id ?? null;
  }
  return null;
}

async function storedGenres(db: Db, identityId: string): Promise<string[]> {
  const row = await db
    .selectFrom("metadata_fields")
    .select("value")
    .where("identity_id", "=", identityId)
    .where("field", "=", "genres")
    .executeTakeFirst();
  if (!row || row.value.length > 262_144) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string").slice(0, 50) : [];
  } catch {
    return [];
  }
}

/** The extra format + score for this decision, or null (setting off, not video, not a family title). */
export async function familyAudioPreference(
  db: Db,
  target: { resourceRef: string; domain: string }
): Promise<{ score: number } | null> {
  if (target.domain !== "movie" && target.domain !== "series" && target.domain !== "anime") return null;
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", FAMILY_AUDIO_SETTING).executeTakeFirst();
  const score = parseFamilyAudioScore(row?.value);
  if (score === null) return null;
  const titleId = await familyAudioTitleId(db, target.resourceRef);
  if (!titleId) return null;
  return isFamilyTitle(await storedGenres(db, titleId)) ? { score } : null;
}
