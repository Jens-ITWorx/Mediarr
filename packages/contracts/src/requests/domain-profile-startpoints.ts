import { z } from "zod";
import { AudioRenditionTargetSchema } from "../audio-rendition-target.js";
import { musicRenditionUpgradeCutoffSchema } from "../music-rendition-quality.js";
import { AudiobookQualityPolicySchema } from "../audiobook-quality-policy.js";
import { comicArchivePolicySchema } from "./comic-archive-policy.js";
export const domainProfileStartpointsSchema = z
  .object({
    startpoints: z
      .array(
        z.discriminatedUnion("model", [
          z
            .object({
              id: z.enum(["music-flac", "music-mp3-320"]),
              domain: z.literal("music"),
              model: z.literal("representation-profile"),
              createPath: z.literal("/representation-profiles"),
              name: z.string(),
              requiredRootDomain: z.literal("music"),
              audioTarget: AudioRenditionTargetSchema,
              upgradeCutoff: musicRenditionUpgradeCutoffSchema.nullable(),
            })
            .strict(),
          z
            .object({
              id: z.literal("audiobook-m4b"),
              domain: z.literal("audiobook"),
              model: z.literal("audio-quality-profile"),
              createPath: z.literal("/policy/profiles"),
              name: z.string(),
              audioPolicy: AudiobookQualityPolicySchema,
            })
            .strict(),
          z
            .object({
              id: z.literal("comic-cbz"),
              domain: z.literal("comic"),
              model: z.literal("comic-quality-profile"),
              createPath: z.literal("/policy/profiles"),
              name: z.string(),
              comicPolicy: comicArchivePolicySchema,
            })
            .strict(),
        ])
      )
      .length(4),
    musicRoots: z
      .array(z.object({ id: z.uuid(), label: z.string().min(1).max(128) }).strict())
      .max(100),
    musicRootsNextAfter: z.uuid().nullable(),
  })
  .strict();
