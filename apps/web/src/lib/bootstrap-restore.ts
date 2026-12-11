import { z } from "zod";
const name = z.string().regex(/^backup-[A-Za-z0-9-]{1,200}$/);
const listSchema = z.object({ available: z.boolean(), reason: z.string().max(2000).nullable(), backups: z.array(z.object({ name, createdAt: z.string().datetime(), sizeBytes: z.number().int().nonnegative().safe(), schemaVersion: z.string().max(256) })).max(100) });
const previewSchema = z.object({ name, sha256: z.string().regex(/^[a-f0-9]{64}$/), schemaVersion: z.string().max(256), accounts: z.number().int().nonnegative().safe(), keyFingerprintCompatible: z.literal(true), confirmationToken: z.string().uuid(), expiresAt: z.string().datetime(), mediaFilesRestored: z.literal(false) });
export type BootstrapRestoreList = z.infer<typeof listSchema>;
export type BootstrapRestorePreview = Omit<z.infer<typeof previewSchema>, "confirmationToken">;
export function readBootstrapRestoreList(value: unknown): BootstrapRestoreList | null { const parsed = listSchema.safeParse(value); return parsed.success && new Set(parsed.data.backups.map(row => row.name)).size === parsed.data.backups.length ? parsed.data : null; }
export function readBootstrapRestorePreview(value: unknown, expected: string) { const parsed = previewSchema.safeParse(value); return parsed.success && parsed.data.name === expected ? parsed.data : null; }
export function isBootstrapRestoreStaged(value: unknown): value is { staged: true; restartRequired: true; mode: "observe"; mediaFilesRestored: false } { const parsed = z.object({ staged: z.literal(true), restartRequired: z.literal(true), mode: z.literal("observe"), mediaFilesRestored: z.literal(false) }).safeParse(value); return parsed.success; }
