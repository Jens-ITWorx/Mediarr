import path from "node:path";
import { z } from "zod";
import { AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE } from "@mediarr/contracts";

const revision = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.strictObject({
  version: z.literal(1),
  purpose: z.literal("desired-reconfiguration"),
  editionId: z.string().uuid(),
  representationId: z.string().uuid(),
  desiredRevision: revision,
  sourceRevision: revision,
  generationRevision: revision,
  bitrate: z.enum(["64k", "96k", "128k", "192k"]),
  policyRevision: revision,
  readinessRevision: revision,
  materialRevision: revision,
  jobHistoryRevision: revision,
  libraryRoot: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (value) => path.isAbsolute(value) && !value.includes("\0") && Buffer.byteLength(value) <= 4096
    ),
  desiredAssignment: z.strictObject({
    sequence: z.number().int().min(1).max(AUDIOBOOK_DESIRED_ASSIGNMENT_MAX_SEQUENCE),
    assignmentSha256: revision,
    rootAuthoritySha256: revision,
  }),
});

export type AudiobookReconfigurationJob = z.infer<typeof schema>;

/** Data validation only: the worker must re-prove desired, policy, source and execution authority. */
export function parseAudiobookReconfigurationJob(
  value: unknown
): Readonly<AudiobookReconfigurationJob> {
  const parsed = schema.parse(value);
  Object.freeze(parsed.desiredAssignment);
  return Object.freeze(parsed);
}
