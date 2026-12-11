import { z } from "zod";
const target = z.object({ id: z.string().uuid(), scheduleName: z.string().min(1).max(200), endpointPresent: z.literal(true) });
const publicSchema = z.object({ revision: z.string().uuid().nullable(), enabled: z.boolean(), targets: z.array(target).max(16) });
const schema = publicSchema.extend({ schedules: z.array(z.object({ name: z.string().min(1).max(200), jobType: z.string().min(1).max(256), enabled: z.boolean(), everyMs: z.number().finite().positive() })).max(500), schedulesIncomplete: z.boolean() });
export type CompletionMonitorView = z.infer<typeof schema>;
export type CompletionMonitorPublic = z.infer<typeof publicSchema>;
export interface CompletionMonitorDraft { enabled: boolean; targets: { id: string; scheduleName: string; endpoint: string }[] }
const unique = (rows: { id: string; scheduleName: string }[]) => new Set(rows.map(row => row.id)).size === rows.length && new Set(rows.map(row => row.scheduleName)).size === rows.length;
export function readCompletionMonitor(value: unknown): CompletionMonitorView | null { const parsed = schema.safeParse(value); return parsed.success && unique(parsed.data.targets) ? parsed.data : null; }
export const completionMonitorDraft = (view: CompletionMonitorView): CompletionMonitorDraft => ({ enabled: view.enabled, targets: view.targets.map(row => ({ id: row.id, scheduleName: row.scheduleName, endpoint: "" })) });
export const completionScheduleEligible = (schedule: CompletionMonitorView["schedules"][number]) => schedule.everyMs >= 6 * 60 * 60_000;
export function completionMonitorPayload(draft: CompletionMonitorDraft, view: CompletionMonitorView) {
  if (draft.targets.length > 16 || !unique(draft.targets) || draft.enabled && !draft.targets.length) return null;
  const targets: { id: string; scheduleName: string; endpoint?: string }[] = [];
  for (const row of draft.targets) {
    const existing = view.targets.some(saved => saved.id === row.id && saved.scheduleName === row.scheduleName);
    if (!z.string().uuid().safeParse(row.id).success || !view.schedules.some(schedule => schedule.name === row.scheduleName && completionScheduleEligible(schedule)) && (draft.enabled || !existing)) return null;
    const endpoint = row.endpoint.trim();
    if (endpoint) { try { const url = new URL(endpoint); if (endpoint.length > 2048 || url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname) return null; } catch { return null; } }
    else if (!existing) return null;
    targets.push({ id: row.id, scheduleName: row.scheduleName, ...(endpoint ? { endpoint } : {}) });
  }
  return { expectedRevision: view.revision, enabled: draft.enabled, targets };
}
export function matchesCompletionMonitorReceipt(value: unknown, expected: NonNullable<ReturnType<typeof completionMonitorPayload>>): value is CompletionMonitorPublic {
  const parsed = publicSchema.safeParse(value);
  return parsed.success && parsed.data.revision !== null && parsed.data.revision !== expected.expectedRevision && parsed.data.enabled === expected.enabled && unique(parsed.data.targets) && parsed.data.targets.length === expected.targets.length && parsed.data.targets.every(row => expected.targets.some(target => target.id === row.id && target.scheduleName === row.scheduleName));
}
