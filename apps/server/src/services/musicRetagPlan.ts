import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  isPartialCalendarDate,
  musicArtistCreditName,
  musicRetagFields,
  musicRetagWriterFields,
  musicTaggingProfileSchema,
  type MusicRetagField,
  type MusicRetagFieldPlan,
  type MusicRetagProvenance,
  type MusicTaggingProfile,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { readMusicTrackArtistCredits } from "./musicArtistCredits.js";

/**
 * Profile-driven retag planning (master TODO 277). Pure decisions plus read-only catalog/provenance
 * reads; the write itself is always the existing reviewed tag-copy (owned copy, preservation proof,
 * original retained). Shared by audio analysis (which seals the writer review) and every preview.
 */
export const MUSIC_TAGGING_PROFILE_KEY = "music.tagging.profile";
export const defaultMusicTaggingProfile: MusicTaggingProfile = {
  version: 1,
  fields: ["title", "album", "discNumber", "trackNumber"],
  policy: "overwrite-managed",
  artwork: "preserve",
  replayGain: "preserve",
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const mbid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const label = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
function bounded(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${size} <= ${max} then ${ref} else null end`;
}

export async function readMusicTaggingProfile(db: Db) {
  const row = await db
    .selectFrom("app_settings")
    .select([bounded(db, "value", 16_384).as("value")])
    .where("key", "=", MUSIC_TAGGING_PROFILE_KEY)
    .executeTakeFirst();
  if (!row) {
    return {
      profile: defaultMusicTaggingProfile,
      isDefault: true,
      revision: digest({ profile: defaultMusicTaggingProfile, stored: null }),
    };
  }
  let parsed: MusicTaggingProfile;
  try {
    parsed = musicTaggingProfileSchema.parse(JSON.parse(row.value ?? ""));
  } catch {
    throw conflict(applicationMessage("apiMessage.the_stored_music_tagging_profile_b07d5ae6f1"));
  }
  return { profile: parsed, isDefault: false, revision: digest({ profile: parsed, stored: row.value }) };
}

type Source = {
  value: string | number | null;
  provenance: MusicRetagProvenance | null;
  missing: string;
};
export type MusicRetagSources = Record<MusicRetagField, Source>;

async function fieldProvenance(
  db: Db,
  identityId: string,
  field: string,
  expected: unknown
): Promise<MusicRetagProvenance | "invalid" | null> {
  const row = await db
    .selectFrom("metadata_fields")
    .select([
      "locked",
      bounded(db, "value", 8192).as("value"),
      bounded(db, "source_provider", 256).as("provider"),
      bounded(db, "source_id", 1024).as("sourceId"),
      bounded(db, "fetched_at", 64).as("fetchedAt"),
    ])
    .where("identity_id", "=", identityId)
    .where("field", "=", field)
    .executeTakeFirst();
  if (!row) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.value ?? "");
  } catch {
    return "invalid";
  }
  if (
    !label.safeParse(row.provider).success ||
    (row.sourceId !== null && !label.safeParse(row.sourceId).success) ||
    !row.fetchedAt ||
    !Number.isFinite(Date.parse(row.fetchedAt)) ||
    ![0, 1].includes(row.locked)
  )
    return "invalid";
  // A provenance row that no longer describes the current value says nothing about it.
  if (JSON.stringify(value) !== JSON.stringify(expected)) return null;
  const provider = row.provider!;
  return {
    source:
      provider === "manual" ? "manual" : provider === "musicbrainz" ? "musicbrainz" : "provider",
    provider,
    reference: row.sourceId,
    locked: row.locked === 1,
    fetchedAt: row.fetchedAt.slice(0, 40),
  };
}
const catalogProvenance: MusicRetagProvenance = {
  source: "catalog",
  provider: null,
  reference: null,
  locked: false,
  fetchedAt: null,
};

/** Read-only canonical values and where each came from. Never reads or touches files. */
export async function readMusicRetagSources(
  db: Db,
  scope: { albumId: string; editionId: string; trackId: string }
): Promise<MusicRetagSources> {
  const row = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .leftJoin("artists as r", "r.identity_id", "a.artist_identity_id")
    .select([
      bounded(db, "r.identity_id", 36).as("artistId"),
      bounded(db, "r.name", 4000).as("artist"),
      bounded(db, "a.title", 4000).as("album"),
      bounded(db, "t.title", 4000).as("title"),
      "a.release_year as year",
      bounded(db, "a.first_release_date", 10).as("firstReleaseDate"),
      "t.disc_number as discNumber",
      "t.track_number as trackNumber",
      bounded(db, "e.external_release_id", 64).as("releaseId"),
      bounded(db, "t.recording_external_id", 64).as("recordingId"),
    ])
    .where("t.id", "=", scope.trackId)
    .where("e.id", "=", scope.editionId)
    .where("a.identity_id", "=", scope.albumId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_track_not_found_0c873bb7ce"), 404);
  const credits = await readMusicTrackArtistCredits(db, scope);
  const releaseId = row.releaseId?.toLowerCase() ?? null;
  const recordingId = row.recordingId?.toLowerCase() ?? null;
  const musicbrainz =
    credits.status === "recorded" && releaseId && mbid.test(releaseId)
      ? ({
          source: "musicbrainz",
          provider: "musicbrainz",
          reference: `release:${releaseId}`,
          locked: false,
          fetchedAt: null,
        } satisfies MusicRetagProvenance)
      : null;
  const text = (value: string | null) => (label.safeParse(value).success ? value : null);
  const resolve = async (
    identityId: string | null,
    field: string,
    value: string | number | null,
    fallback: MusicRetagProvenance | null
  ): Promise<{ value: string | number | null; provenance: MusicRetagProvenance | null }> => {
    if (value === null) return { value, provenance: null };
    const found = identityId ? await fieldProvenance(db, identityId, field, value) : null;
    if (found === "invalid") return { value: null, provenance: null };
    return { value, provenance: found ?? fallback ?? catalogProvenance };
  };
  const year =
    typeof row.year === "number" && Number.isInteger(row.year) && row.year >= 1 && row.year <= 9999
      ? row.year
      : null;
  const firstReleaseDate =
    year !== null &&
    isPartialCalendarDate(row.firstReleaseDate) &&
    row.firstReleaseDate.slice(0, 4) === String(year)
      ? row.firstReleaseDate
      : null;
  const albumArtist = await resolve(row.artistId, "name", text(row.artist), null);
  const trackCredit = credits.status === "recorded" ? musicArtistCreditName(credits.track) : null;
  const releaseCredit =
    credits.status === "recorded" ? musicArtistCreditName(credits.release) : null;
  const dateValue = firstReleaseDate
    ? await resolve(scope.albumId, "firstReleaseDate", firstReleaseDate, null)
    : await resolve(scope.albumId, "year", year, null);
  const integer = (value: unknown, max: number) =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max
      ? value
      : null;
  const disc = integer(row.discNumber, 1000);
  const track = integer(row.trackNumber, 10000);
  return {
    title: {
      ...(await resolve(null, "title", text(row.title), musicbrainz)),
      missing: "The catalog track has no valid title",
    },
    album: {
      ...(await resolve(scope.albumId, "title", text(row.album), null)),
      missing: "The album title or its provenance requires review",
    },
    discNumber: {
      value: disc,
      provenance: disc === null ? null : (musicbrainz ?? catalogProvenance),
      missing: "The catalog track has no valid disc number",
    },
    trackNumber: {
      value: track,
      provenance: track === null ? null : (musicbrainz ?? catalogProvenance),
      missing: "The catalog track has no valid track number",
    },
    artist: trackCredit
      ? { value: trackCredit, provenance: musicbrainz, missing: "" }
      : releaseCredit
        ? { value: releaseCredit, provenance: musicbrainz, missing: "" }
        : { ...albumArtist, missing: "No track or album artist credit is recorded" },
    albumArtist: releaseCredit
      ? { value: releaseCredit, provenance: musicbrainz, missing: "" }
      : { value: null, provenance: null, missing: "An exact recorded MusicBrainz release artist credit is required" },
    date: {
      value: dateValue.value === null ? null : String(dateValue.value),
      provenance: dateValue.provenance,
      missing: "The album has no release date",
    },
    musicBrainzReleaseId:
      releaseId && mbid.test(releaseId)
        ? {
            value: releaseId,
            provenance: {
              source: "musicbrainz",
              provider: "musicbrainz",
              reference: `release:${releaseId}`,
              locked: false,
              fetchedAt: null,
            },
            missing: "",
          }
        : { value: null, provenance: null, missing: "This edition has no MusicBrainz release" },
    musicBrainzRecordingId:
      recordingId && mbid.test(recordingId)
        ? {
            value: recordingId,
            provenance: {
              source: "musicbrainz",
              provider: "musicbrainz",
              reference: `recording:${recordingId}`,
              locked: false,
              fetchedAt: null,
            },
            missing: "",
          }
        : { value: null, provenance: null, missing: "This track has no MusicBrainz recording" },
  };
}

/** Values the file carried at its last analysis; `undefined` means the tag was never observed. */
export type MusicRetagCurrent = Partial<Record<MusicRetagField, string | null>>;
export const musicRetagObservedSchema = z
  .object({
    version: z.literal(1),
    musicBrainzReleaseId: label.nullable(),
    musicBrainzRecordingId: label.nullable(),
  })
  .strict();
export function musicRetagCurrent(
  tags: {
    title: string | null;
    artist: string | null;
    albumArtist: string | null;
    album: string | null;
    date: string | null;
    discNumber: number | null;
    trackNumber: number | null;
  },
  observed: unknown
): MusicRetagCurrent {
  const parsed = musicRetagObservedSchema.safeParse(observed);
  return {
    title: tags.title,
    album: tags.album,
    discNumber: tags.discNumber === null ? null : String(tags.discNumber),
    trackNumber: tags.trackNumber === null ? null : String(tags.trackNumber),
    artist: tags.artist,
    albumArtist: tags.albumArtist,
    date: tags.date,
    ...(parsed.success
      ? {
          musicBrainzReleaseId: parsed.data.musicBrainzReleaseId,
          musicBrainzRecordingId: parsed.data.musicBrainzRecordingId,
        }
      : {}),
  };
}

/** Exactly the tags the owned copy receives; an absent core tag keeps its raw comments untouched. */
export type MusicRetagWriterTags = {
  title?: string;
  album?: string;
  discNumber?: number;
  trackNumber?: number;
  artist?: string;
  albumArtist?: string;
  date?: string;
  musicBrainzReleaseId?: string;
  musicBrainzRecordingId?: string;
};
export type MusicRetagPlan = {
  fields: MusicRetagFieldPlan[];
  writes: MusicRetagField[];
  writerTags: MusicRetagWriterTags | null;
  reason: string | null;
  digest: string;
};
const CORE = ["title", "album", "discNumber", "trackNumber"] as const;

/** Pure: decide each field and the exact tag set the reviewed writer will set on the owned copy. */
export function planMusicRetag(input: {
  profile: MusicTaggingProfile;
  sources: MusicRetagSources;
  current: MusicRetagCurrent;
  codec: "flac" | "mp3";
}): MusicRetagPlan {
  const writable = new Set<string>(musicRetagWriterFields[input.codec]);
  const overwrite = input.profile.policy === "overwrite-managed";
  const fields = musicRetagFields.map((field): MusicRetagFieldPlan => {
    const managed = input.profile.fields.includes(field);
    const source = input.sources[field];
    const proposed = source.value === null ? null : String(source.value);
    const known = field in input.current;
    const current = known ? (input.current[field] ?? null) : null;
    const row = { field, managed, current, proposed, provenance: source.provenance };
    if (!managed)
      return { ...row, action: "unmanaged", reason: "Not managed by the tagging profile" };
    if (!writable.has(field))
      return {
        ...row,
        action: "skip",
        reason: "The pinned MP3 writer manages title, album, disc, track and explicitly reviewed album artist",
      };
    if (proposed === null) return { ...row, action: "skip", reason: source.missing };
    if (!known && !overwrite)
      return { ...row, action: "skip", reason: "Analyze the file again to observe this tag" };
    if (known && current === proposed)
      return {
        ...row,
        action: "keep",
        reason:
          overwrite && (CORE as readonly string[]).includes(field)
            ? "Already matches; set again unchanged"
            : "Already matches",
      };
    if (!overwrite && current !== null && current !== "")
      return {
        ...row,
        action: "keep",
        reason: "Already tagged; the profile only fills missing tags",
      };
    return { ...row, action: "write", reason: null };
  });
  const byField = new Map(fields.map((row) => [row.field, row]));
  let reason: string | null = null;
  const tags: MusicRetagWriterTags = {};
  // Core tags enter the review only when written, or (overwrite) re-set to the canonical value as
  // the bounded correction always did. Unmanaged and fill-missing-kept tags are never re-rendered.
  for (const field of CORE) {
    const row = byField.get(field)!;
    const set = row.action === "write" || (overwrite && row.action === "keep");
    if (!set || row.proposed === null) continue;
    if (field === "discNumber" || field === "trackNumber") tags[field] = Number(row.proposed);
    else tags[field] = row.proposed;
  }
  for (const field of [
    "artist",
    "albumArtist",
    "date",
    "musicBrainzReleaseId",
    "musicBrainzRecordingId",
  ] as const) {
    const row = byField.get(field)!;
    if (row.action === "write" && row.proposed) tags[field] = row.proposed;
  }
  const managesExtras = input.profile.fields.some((field) => !(CORE as readonly string[]).includes(field));
  const missingCore = CORE.filter(
    (field) => input.profile.fields.includes(field) && input.sources[field].value === null
  );
  if (missingCore.length && !managesExtras)
    // Same as the bounded correction: no review is sealed when the catalog lacks a core tag.
    reason = input.sources[missingCore[0]!].missing;
  else if (input.codec === "mp3" && CORE.some((field) => tags[field] === undefined))
    reason =
      "The pinned MP3 writer re-sets title, album, disc and track together; manage all four with overwrite to retag MP3";
  const writerTags = reason || !Object.keys(tags).length ? null : tags;
  const writes = fields.filter((row) => row.action === "write").map((row) => row.field);
  if (!reason && !writes.length) reason = "The file already matches the tagging profile";
  return {
    fields,
    writes,
    writerTags,
    reason,
    digest: digest({ fields, writerTags, profile: input.profile }),
  };
}

export async function readMusicRetagPlan(
  db: Db,
  scope: { albumId: string; editionId: string; trackId: string },
  current: MusicRetagCurrent,
  codec: "flac" | "mp3"
) {
  const { profile, revision } = await readMusicTaggingProfile(db);
  const sources = await readMusicRetagSources(db, scope);
  return { profileRevision: revision, profile, ...planMusicRetag({ profile, sources, current, codec }) };
}
