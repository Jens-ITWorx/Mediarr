import { z } from "zod";
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const videoUpgradeProtectionParamsSchema = z.object({ kind: z.enum(["movie", "series"]), id: z.string().uuid() }).strict();
export const videoUpgradeProtectionSnapshotSchema = z.object({
  kind: z.enum(["movie", "series"]), id: z.string().uuid(), protected: z.boolean(), revision,
  updatedAt: z.string().datetime().nullable(), activationState: z.enum(["available", "import_in_progress", "review_required"]),
}).strict();
export const videoUpgradeProtectionWriteSchema = z.object({ protected: z.boolean(), expectedRevision: revision, operationId: z.string().uuid() }).strict();
export const videoUpgradeProtectionReceiptSchema = z.object({ operationId: z.string().uuid(), reviewedRevision: revision, snapshot: videoUpgradeProtectionSnapshotSchema }).strict();
export type VideoUpgradeProtectionSnapshot = z.infer<typeof videoUpgradeProtectionSnapshotSchema>;
export type VideoUpgradeProtectionReceipt = z.infer<typeof videoUpgradeProtectionReceiptSchema>;
