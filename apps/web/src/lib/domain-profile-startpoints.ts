import { z } from "zod";
import { domainProfileStartpointsSchema } from "@mediarr/contracts/requests/domain-profile-startpoints";
import { comicArchivePolicySchema } from "@mediarr/contracts/requests/comic-archive-policy";
export type DomainProfileStartpoints = z.infer<typeof domainProfileStartpointsSchema>;
export type DomainProfileStartpoint = DomainProfileStartpoints["startpoints"][number];
export function readDomainProfileStartpoints(
  input: unknown,
  after?: string
): DomainProfileStartpoints | null {
  const p = domainProfileStartpointsSchema.safeParse(input);
  if (!p.success) return null;
  const v = p.data;
  const flac = v.startpoints.find((row) => row.id === "music-flac"),
    mp3 = v.startpoints.find((row) => row.id === "music-mp3-320"),
    book = v.startpoints.find((row) => row.id === "audiobook-m4b"),
    comic = v.startpoints.find((row) => row.id === "comic-cbz");
  if (
    !flac ||
    flac.model !== "representation-profile" ||
    flac.audioTarget.tier !== "lossless" ||
    flac.audioTarget.codec !== "flac" ||
    flac.upgradeCutoff !== null ||
    !mp3 ||
    mp3.model !== "representation-profile" ||
    mp3.audioTarget.tier !== "lossy" ||
    mp3.audioTarget.codec !== "mp3" ||
    mp3.upgradeCutoff?.minBitrateKbps !== 320 ||
    !book ||
    book.model !== "audio-quality-profile" ||
    book.audioPolicy.container !== "m4b" ||
    book.audioPolicy.target.codec !== "aac" ||
    !comic ||
    comic.model !== "comic-quality-profile" ||
    comic.comicPolicy.allowedFormats.length !== 1 ||
    comic.comicPolicy.allowedFormats[0] !== "cbz"
  )
    return null;
  if (
    new Set(v.startpoints.map((row) => row.id)).size !== 4 ||
    new Set(v.musicRoots.map((row) => row.id)).size !== v.musicRoots.length ||
    v.musicRoots.some((row) => after !== undefined && row.id <= after) ||
    (v.musicRootsNextAfter !== null &&
      (v.musicRoots.length !== 100 || v.musicRoots.at(-1)?.id !== v.musicRootsNextAfter))
  )
    return null;
  return v;
}
/** Build only the existing native creation body; selecting a startpoint never assigns it. */
export function domainProfileCreation(
  value: DomainProfileStartpoints,
  id: string,
  name: string,
  rootId: string | null
): { path: "/representation-profiles" | "/policy/profiles"; body: Record<string, unknown> } | null {
  const point = value.startpoints.find((row) => row.id === id);
  if (
    !point ||
    !name.trim() ||
    name.trim().length > (point.model === "representation-profile" ? 80 : 120)
  )
    return null;
  if (point.model === "representation-profile") {
    if (!rootId || !value.musicRoots.some((root) => root.id === rootId)) return null;
    return {
      path: point.createPath,
      body: {
        name: name.trim(),
        domain: "music",
        isDefault: false,
        slots: [
          {
            key: "primary",
            label: name.trim().slice(0, 64),
            qualityProfileId: null,
            rootFolderId: rootId,
            clientTag: null,
            required: true,
            audioTarget: point.audioTarget,
            ...(point.upgradeCutoff !== null ? { upgradeCutoff: point.upgradeCutoff } : {}),
          },
        ],
      },
    };
  }
  return point.model === "audio-quality-profile"
    ? { path: point.createPath, body: { name: name.trim(), audioPolicy: point.audioPolicy } }
    : { path: point.createPath, body: { name: name.trim(), comicPolicy: point.comicPolicy } };
}
const archive = z
  .object({
    seriesId: z.uuid(),
    profileId: z.uuid().nullable(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    policy: comicArchivePolicySchema.nullable(),
    policyInvalid: z.boolean(),
    options: z
      .array(
        z
          .object({ id: z.uuid(), name: z.string().max(256), policy: comicArchivePolicySchema })
          .strict()
      )
      .max(200),
    nextAfter: z.uuid().nullable(),
  })
  .strict();
export type ComicArchiveProfile = z.infer<typeof archive>;
export function readComicArchiveProfile(
  input: unknown,
  seriesId: string
): ComicArchiveProfile | null {
  const p = archive.safeParse(input);
  if (
    !p.success ||
    p.data.seriesId !== seriesId ||
    new Set(p.data.options.map((row) => row.id)).size !== p.data.options.length
  )
    return null;
  if (
    (p.data.profileId === null && (p.data.policy !== null || p.data.policyInvalid)) ||
    (p.data.policyInvalid && p.data.policy !== null)
  )
    return null;
  return p.data;
}
