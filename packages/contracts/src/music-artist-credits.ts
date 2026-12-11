import { z } from "zod";

const mbid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const text = z
  .string()
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
export const musicArtistCreditsSchema = z
  .array(
    z
      .object({
        name: text.refine((value) => value.trim().length > 0),
        joinphrase: text,
        artistMbid: mbid.nullable(),
      })
      .strict()
  )
  .min(1)
  .max(32)
  .refine(
    (credits) => credits.map((credit) => credit.name + credit.joinphrase).join("").length <= 1000
  );
export type MusicArtistCredits = z.infer<typeof musicArtistCreditsSchema>;

export function musicArtistCreditName(credits: MusicArtistCredits | null | undefined) {
  return credits?.map((credit) => credit.name + credit.joinphrase).join("") ?? null;
}

export const musicEditionCreditsSchema = z
  .object({
    version: z.literal(1),
    releaseMbid: mbid,
    releaseGroupMbid: mbid,
    release: musicArtistCreditsSchema.nullable(),
    tracks: z
      .array(
        z
          .object({
            disc: z.number().int().min(1).max(64),
            track: z.number().int().min(1).max(10000),
            title: text.refine((value) => value.trim().length > 0),
            recordingId: mbid.nullable(),
            credits: musicArtistCreditsSchema.nullable(),
          })
          .strict()
      )
      .min(1)
      .max(10000),
  })
  .strict()
  .refine((evidence) => {
    const positions = new Set(evidence.tracks.map((track) => `${track.disc}:${track.track}`));
    const discs = new Map<number, number[]>();
    for (const track of evidence.tracks) {
      const tracks = discs.get(track.disc) ?? [];
      tracks.push(track.track);
      discs.set(track.disc, tracks);
    }
    return (
      positions.size === evidence.tracks.length &&
      [...discs.keys()].every((disc) => disc <= discs.size) &&
      [...discs.values()].every((tracks) => tracks.every((track) => track <= tracks.length)) &&
      new TextEncoder().encode(JSON.stringify(evidence)).byteLength <= 1_000_000
    );
  });
export type MusicEditionCredits = z.infer<typeof musicEditionCreditsSchema>;

export const musicTrackArtistCreditsSchema = z
  .object({
    status: z.enum(["unknown", "recorded", "invalid"]),
    release: musicArtistCreditsSchema.nullable(),
    track: musicArtistCreditsSchema.nullable(),
  })
  .strict()
  .refine(
    (evidence) =>
      evidence.status === "recorded" || (evidence.release === null && evidence.track === null)
  );
