import { domainProfileStartpointsSchema } from "@mediarr/contracts/requests/domain-profile-startpoints";
import type { Db } from "@mediarr/database";
/** Drafts for the real native editors. Reading a startpoint never assigns, monitors or acquires media. */
export async function readDomainProfileStartpoints(db: Db, rootAfter?: string) {
  const roots = await db
    .selectFrom("root_folders")
    .select(["id", "label"])
    .where("domain", "=", "music")
    .where("id", ">", rootAfter ?? "")
    .orderBy("id")
    .limit(101)
    .execute();
  return domainProfileStartpointsSchema.parse({
    startpoints: [
      {
        id: "music-flac",
        domain: "music",
        model: "representation-profile",
        createPath: "/representation-profiles",
        name: "Music FLAC",
        requiredRootDomain: "music",
        audioTarget: { version: 1, tier: "lossless", codec: "flac" },
        upgradeCutoff: null,
      },
      {
        id: "music-mp3-320",
        domain: "music",
        model: "representation-profile",
        createPath: "/representation-profiles",
        name: "Music MP3 320",
        requiredRootDomain: "music",
        audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
        upgradeCutoff: { minBitrateKbps: 320 },
      },
      {
        id: "audiobook-m4b",
        domain: "audiobook",
        model: "audio-quality-profile",
        createPath: "/policy/profiles",
        name: "Audiobook M4B",
        audioPolicy: {
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
          container: "m4b",
        },
      },
      {
        id: "comic-cbz",
        domain: "comic",
        model: "comic-quality-profile",
        createPath: "/policy/profiles",
        name: "Comics CBZ",
        comicPolicy: { version: 1, allowedFormats: ["cbz"] },
      },
    ],
    musicRoots: roots
      .slice(0, 100)
      .map((root, index) => ({
        id: root.id,
        label: (
          root.label?.replace(/[\u0000-\u001f\u007f]/g, "").trim() || `Music root ${index + 1}`
        ).slice(0, 128),
      })),
    musicRootsNextAfter: roots.length > 100 ? roots[99]!.id : null,
  });
}
