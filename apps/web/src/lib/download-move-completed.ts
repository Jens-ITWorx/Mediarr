import { z } from "zod";
import {
  downloadMovePreviewSchema,
  downloadMoveReceiptSchema,
  downloadMoveTargetSchema,
  downloadMoveBlockedReasonSchema,
  type DownloadMoveTarget,
  type DownloadMovePreview,
  type DownloadMoveReceipt,
} from "@mediarr/contracts/requests/download-move-completed";
export type { DownloadMoveTarget, DownloadMovePreview, DownloadMoveReceipt };
export function safeDownloadRelative(value: string): boolean {
  return (
    value.length <= 2048 &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !/^(?:[\\/]|[A-Za-z]:)/.test(value) &&
    !value.split(/[\\/]/).some((part) => part === "." || part === "..")
  );
}
export function downloadMovePath(clientId: string, externalId: string): string | null {
  return z.uuid().safeParse(clientId).success &&
    externalId.length > 0 &&
    externalId.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(externalId)
    ? `/download-clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(externalId)}/move-completed`
    : null;
}
const roots = z.object({
  roots: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        kind: z.enum(["downloads", "import"]),
        label: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[^\u0000-\u001f\u007f\\/]+$/)
          .optional(),
      })
    )
    .max(1000),
  allowTargets: z.boolean(),
});
export function readDownloadMoveRoots(input: unknown) {
  const parsed = roots.safeParse(input);
  return parsed.success &&
    new Set(parsed.data.roots.map((root) => root.id)).size === parsed.data.roots.length
    ? parsed.data
    : null;
}
const relative = z.string().refine(safeDownloadRelative);
const folders = z.object({
  rootId: z.string().min(1).max(200),
  relativePath: relative,
  parent: relative.nullable(),
  entries: z
    .array(z.object({ name: z.string().min(1).max(1024), relativePath: relative }))
    .max(200),
  nextOffset: z.number().int().min(1).max(100000).nullable(),
  selectable: z.boolean(),
  blockedReason: downloadMoveBlockedReasonSchema.nullable(),
  proof: z.object({
    namespace: z.literal("configured-client-path-mapping"),
    remoteWriteability: z.literal("not-proven"),
  }),
});
export type DownloadMoveFolderPage = z.infer<typeof folders>;
export function readDownloadMoveFolders(
  input: unknown,
  rootId: string,
  path: string,
  offset: number
): DownloadMoveFolderPage | null {
  const parsed = folders.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean),
    expectedParent = parts.length ? parts.slice(0, -1).join("/") : null;
  if (
    value.rootId !== rootId ||
    value.relativePath !== path.replace(/\\/g, "/") ||
    (value.parent === null ? null : value.parent.replace(/\\/g, "/")) !== expectedParent ||
    (value.nextOffset !== null && value.nextOffset <= offset) ||
    value.selectable !== (value.blockedReason === null) ||
    new Set(value.entries.map((entry) => entry.relativePath)).size !== value.entries.length
  )
    return null;
  const prefix = parts.length ? parts.join("/") + "/" : "";
  if (
    value.entries.some((entry) => {
      const target = entry.relativePath.replace(/\\/g, "/");
      return (
        !target.startsWith(prefix) ||
        target.slice(prefix.length).includes("/") ||
        target === prefix ||
        target.slice(prefix.length) !== entry.name
      );
    })
  )
    return null;
  return value;
}
export function sameDownloadMoveTarget(
  a: DownloadMoveTarget | null,
  b: DownloadMoveTarget | null
): boolean {
  return a === null
    ? b === null
    : b !== null && a.rootId === b.rootId && a.relativePath === b.relativePath;
}
export function readDownloadMoveReview(
  input: unknown,
  clientId: string,
  externalId: string,
  enabled: boolean,
  target: DownloadMoveTarget | null,
  now = Date.now()
): DownloadMovePreview | null {
  const parsed = downloadMovePreviewSchema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (
    value.clientId !== clientId ||
    value.externalId !== externalId ||
    value.enabled !== enabled ||
    !sameDownloadMoveTarget(value.target, target) ||
    (target !== null &&
      (!downloadMoveTargetSchema.safeParse(target).success ||
        !safeDownloadRelative(target.relativePath)))
  )
    return null;
  if (value.state === "held")
    return value.blockedReason !== null &&
      value.reviewToken === null &&
      value.revision === null &&
      value.mode === null &&
      value.effect === null &&
      value.expiresAt === null
      ? value
      : null;
  if (
    value.blockedReason !== null ||
    !value.reviewToken ||
    !value.revision ||
    !value.mode ||
    !value.expiresAt ||
    Date.parse(value.expiresAt) <= now ||
    Date.parse(value.expiresAt) > now + 125000 ||
    (enabled && (!target || !value.proof)) ||
    (!enabled && value.proof !== null) ||
    value.effect !==
      (value.mode === "after-completion"
        ? "configure-future-completion"
        : "move-completed-data-now")
  )
    return null;
  return value;
}
export function readDownloadMoveReceipt(
  input: unknown,
  clientId: string,
  externalId: string,
  operationId: string,
  mode?: DownloadMoveReceipt["mode"]
): DownloadMoveReceipt | null {
  const parsed = downloadMoveReceiptSchema.safeParse(input);
  return parsed.success &&
    parsed.data.clientId === clientId &&
    parsed.data.externalId === externalId &&
    parsed.data.operationId === operationId &&
    (mode === undefined || parsed.data.mode === mode)
    ? parsed.data
    : null;
}
export type DownloadMoveFlow = {
  operationId: string;
  stage: "pending" | "uncertain" | "settled";
  mode: DownloadMoveReceipt["mode"];
  receipt?: DownloadMoveReceipt;
} | null;
export function settleDownloadMoveFlow(
  old: DownloadMoveFlow | undefined,
  operationId: string,
  next: DownloadMoveFlow
): DownloadMoveFlow | undefined {
  return old?.operationId === operationId ? next : old;
}
