import { z } from "zod";

export const torrentRetirementParamsSchema = z
  .object({ torrentId: z.string().min(1).max(160) })
  .strict();
export const torrentRetirementApplySchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export const torrentRetirementReconcileSchema = z.object({}).strict();
export type TorrentRetirementApply = z.infer<typeof torrentRetirementApplySchema>;
export type TorrentRetirementReconcile = z.infer<typeof torrentRetirementReconcileSchema>;
export type TorrentRetirementStatus = "queued" | "uncertain" | "needs_review" | "retired";
export interface TorrentRetirementReceipt {
  id: string;
  torrentId: string;
  status: TorrentRetirementStatus;
  jobId: string | null;
  reason: string | null;
  deleteData: false;
  canReconcile: boolean;
}
export interface TorrentRetirementReview {
  torrentId: string;
  canApply: boolean;
  revision: string | null;
  reason: string | null;
  deleteData: false;
  receipt: TorrentRetirementReceipt | null;
}
